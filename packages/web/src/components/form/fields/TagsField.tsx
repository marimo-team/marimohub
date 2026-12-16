import { isPathTag } from '@marimo-hub/core/tag-paths';
import { TagField } from '@/components/ui/TagField';
import type { TagFieldValue } from '@/lib/tagFieldValue';
import { useFieldContext } from '../form-context';

export function TagsField({ namespaces = false }: { namespaces?: boolean }) {
	const field = useFieldContext<TagFieldValue>();
	const value = field.state.value;
	const hint = namespaces
		? 'Use team/repo for namespaces.'
		: 'Select a tag and press Backspace to remove it.';
	return (
		<TagField
			label="Tags"
			value={value}
			onChange={field.handleChange}
			onBlur={field.handleBlur}
			description={
				namespaces && value.tags.some((tag) => tag.includes('/') && !isPathTag(tag))
					? "Some tags won't be treated as a namespace (use lowercase segments like team/repo)."
					: `Press Enter or comma to add a tag. ${hint}`
			}
		/>
	);
}
