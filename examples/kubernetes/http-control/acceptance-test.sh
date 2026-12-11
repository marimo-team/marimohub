#!/usr/bin/env bash
set -euo pipefail

profile=${1:?Pass the name of a disposable Minikube profile}
cd "$(dirname "$0")/../../.."
mk() { minikube -p "$profile" "$@"; }
k() { kubectl --context "$profile" "$@"; }
mk status >/dev/null
build_dir=$(mktemp -d)
trap 'rm -r "$build_dir"' EXIT

pnpm exec vp pack examples/kubernetes/http-control/acceptance.mjs --no-config --shims --out-dir "$build_dir/hub"
sdk_version=$(node -p 'require("./packages/compute-kubernetes/node_modules/@kubernetes/client-node/package.json").version')
cat > "$build_dir/hub/Dockerfile" <<EOF_HUB
FROM node:24-slim
WORKDIR /app
RUN npm install --omit=dev --no-audit --no-fund @kubernetes/client-node@$sdk_version
COPY acceptance.mjs .
CMD ["node", "acceptance.mjs"]
EOF_HUB
mkdir "$build_dir/kernel"
cp packages/compute-fargate/agent/fargate_agent.py "$build_dir/kernel/"
cat > "$build_dir/kernel/Dockerfile" <<EOF_KERNEL
FROM python:3.12-slim
RUN apt-get update && apt-get install -y --no-install-recommends tini && pip install --no-cache-dir marimo==$(node scripts/marimo-version.mjs)
WORKDIR /workspace
COPY --chmod=755 fargate_agent.py /usr/local/bin/marimohub-sandbox-agent
EOF_KERNEL
mk image build -t mh-acceptance-kernel:local "$build_dir/kernel"
mk image build -t mh-acceptance-hub:local "$build_dir/hub"

# Exclusive namespaces keep the GC assertions independent of other workloads.
k create namespace marimohub
trap 'k delete namespace marimohub --wait=false; rm -r "$build_dir"' EXIT
k create namespace marimo-kernels
trap 'k delete namespace marimohub marimo-kernels --wait=false; rm -r "$build_dir"' EXIT
node --input-type=module <<'JS' | k apply -f -
import { readFileSync } from 'node:fs';
import { parseAllDocuments, stringify } from 'yaml';
const resources = parseAllDocuments(readFileSync('examples/kubernetes/rbac.yaml', 'utf8')).map(doc => doc.toJS());
const role = resources.find(resource => resource.kind === 'Role');
const exec = role.rules.find(rule => rule.resources.includes('pods/exec'));
exec.resources = ['secrets'];
exec.verbs = ['create'];
console.log(resources.filter(resource => resource.kind !== 'Namespace').map(resource => stringify(resource)).join('---\n'));
JS
k apply -f examples/kubernetes/http-control/proxy-networkpolicy.yaml
hub=system:serviceaccount:marimohub:marimohub
for verb in get create; do
	answer=$(k auth can-i "$verb" pods --subresource=exec -n marimo-kernels --as="$hub" || true)
	[[ "$answer" == no ]]
done
k run acceptance -n marimohub --image=mh-acceptance-hub:local --image-pull-policy=Never \
	--labels=app=marimohub --restart=Never --overrides='{"spec":{"serviceAccountName":"marimohub","activeDeadlineSeconds":240}}'
if ! k wait -n marimohub pod/acceptance --for=jsonpath='{.status.phase}'=Succeeded --timeout=250s; then
	k describe -n marimohub pod/acceptance
	k logs -n marimohub acceptance
	exit 1
fi
k logs -n marimohub acceptance
for resource in pods services secrets; do
	k wait -n marimo-kernels --for=delete "$resource" --all --timeout=60s
done
echo "HTTP control acceptance passed on $profile"
