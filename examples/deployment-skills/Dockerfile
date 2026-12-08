ARG HUB_IMAGE=ghcr.io/marimo-team/marimohub:latest
ARG SANDBOX_IMAGE=ghcr.io/marimo-team/marimo-sandbox:latest
FROM scratch AS skills
COPY . /opt/marimohub/skills/

FROM ${SANDBOX_IMAGE} AS sandbox
COPY --from=skills /opt/marimohub/skills/ /opt/marimohub/skills/

FROM ${HUB_IMAGE} AS hub
COPY --from=skills /opt/marimohub/skills/ /opt/marimohub/skills/
ENV MARIMOHUB_SKILLS_DIR=/opt/marimohub/skills
