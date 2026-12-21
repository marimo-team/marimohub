import { fileChanges } from '@/lib/agentSkills';
import {
	referenceText,
	supportBytes,
	bundleRequirements,
	ASSET_WARNING,
	SCRIPT_WARNING,
} from '@marimo-hub/core/skill-bundle';
import type { SkillFile } from '@marimo-hub/core/skill-bundle';
import { FileText, FileCode, FileBox } from 'lucide-react';

function preview(file: SkillFile) {
	try {
		const text = referenceText(file.base64);
		return text.includes('\0') ? 'Binary file' : text || '(Empty file)';
	} catch {
		return 'Binary file';
	}
}

export function SupportingFiles({
	files: supplied,
	previous,
}: {
	files?: SkillFile[];
	previous?: SkillFile[];
}) {
	if (!supplied?.length && !previous?.length) return null;
	const files = supplied ?? [];
	const changes = previous && fileChanges(previous, files);
	const requirements = bundleRequirements(files);
	return (
		<div className="my-2 space-y-2 text-xs">
			<div className="flex justify-between font-medium">
				<span>Supporting files ({files.length})</span>
				<span className="text-muted-foreground">{supportBytes(files).toLocaleString()} bytes</span>
			</div>
			<div className="divide-y rounded-md border bg-background">
				{files.map((file) => {
					const Icon = file.path.startsWith('scripts/')
						? FileCode
						: file.path.startsWith('assets/')
							? FileBox
							: FileText;
					return (
						<details key={file.path}>
							<summary className="cursor-pointer px-2 py-1.5 hover:bg-muted">
								<Icon className="mx-1 inline size-3.5 text-muted-foreground" />
								<span className="font-mono wrap-anywhere">{file.path}</span>
								{changes?.has(file.path) && (
									<span className="ml-2 font-medium text-primary">{changes.get(file.path)}</span>
								)}
							</summary>
							<pre className="max-h-40 overflow-auto bg-muted/50 p-3 whitespace-pre-wrap wrap-anywhere">
								{preview(file)}
							</pre>
						</details>
					);
				})}
				{previous?.map(({ path }) => {
					if (changes?.get(path) !== 'Removed') return null;
					return (
						<p key={path} className="px-2 py-1.5 text-destructive">
							<span className="font-mono wrap-anywhere">{path}</span> Removed
						</p>
					);
				})}
			</div>
			{requirements.includes('sandbox_assets') && (
				<p className="text-muted-foreground">{ASSET_WARNING}</p>
			)}
			{requirements.includes('script_execution') && (
				<p className="text-amber-700 dark:text-amber-400">{SCRIPT_WARNING}</p>
			)}
		</div>
	);
}
