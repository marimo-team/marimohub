---
description: Add project instructions, import skill folders and restore an earlier skill revision for notebook agents and project chat.
---

# Share agent instructions and skills across notebooks

To share instructions with a project, open **Integrations → Add integration → Agent context**
or edit an existing integration. Each integration holds up to 16 skills. Give
each skill a unique name across active sources so Chat can load it unambiguously.
Project managers can also [manage skills in Chat](../ai.md#manage-skills)
without leaving a draft.

Under **Skills**, search by name or description and press Enter to open the
first match. Choose **New skill** to start from scratch or **Duplicate** to
adapt a skill. **Preview** renders the Markdown body. **All skills** keeps
your edits in the draft. Saving applies all edits to the integration together.

## Restore one skill

Project managers can restore project skills. Super admins restore inherited
skills in **Org defaults** after reviewing **Project impact**. For org defaults,
**History** requires a complete scan or a partial scan covering at least one
project.

1. Save or discard your drafts. Open **History** from the skill list or an
   individual skill.
2. Select a change to load its diff. Choose **Load older versions** for earlier
   changes. If history has a gap or the preceding revision is incompatible,
   **Snapshot** shows the saved files without a diff or author.
3. Choose **Preview restore** to review `SKILL.md` and its supporting files.
   **Restore skill** saves a new integration version. Other skills and settings
   stay unchanged.

History follows exact names. To recreate a removed or renamed skill, select
its old name and a version before removal. The renamed copy stays in place.
If the name was reused or a gap prevents checking for reuse, rename the
current skill first.

When you return to the tab, **Restore skill** waits for history and access
checks. If the integration changed, reopen the editor. Losing access hides
the history.

## Import skills

1. Select **Import skills** in the integration editor or **+ → Skills → Import skills**
   in Chat. Use **Choose SKILL.md** for instructions alone. Use **Choose folder**
   for a skill with supporting files, a `skills/` directory, a Claude Code plugin,
   or a collection of plugins.
2. Review the source paths and select the skills to import. Unchanged skills
   are skipped. Use **Replace** only for a copy in this draft. If another
   integration or the deployment uses the name, **Rename** the incoming skill.
3. Choose **Import selected** and review the draft. In Chat, select **Save skills**.
   In Integrations, select **Add integration** or **Save changes**. If someone
   else edited the integration, copy your changes before reopening it.

<figure class="doc-screenshot doc-screenshot--narrow">
  <a href="/screenshots/skill-folder-import.png" target="_blank" rel="noreferrer" aria-label="Open full-size screenshot: Review a skill folder before importing it (new tab)">
    <img src="/screenshots/skill-folder-import.png" alt="Import skills preview for weekly-report with references/metrics.md expanded alongside a CSV asset and a Python script" width="871" height="869" loading="lazy" decoding="async" />
  </a>
  <figcaption>Chat can read the text reference. Assets are available in sandboxes. Imported scripts are stored for review only.</figcaption>
</figure>

After saving, open **Chat** and type `/` followed by the skill name, such as
`/weekly-report`. Select the skill and check that it appears above your message.

The browser finds `<name>/SKILL.md` under `skills/`, `.agents/skills/`, and
`.claude/skills/`, including inside nested plugins. A plugin’s
`.claude-plugin/plugin.json` can point to additional local directories such as
`./guides`. If the manifest omits `skills` and the plugin has no `skills/`
directory, the importer looks for `SKILL.md` at the plugin root.

Imported skills need a YAML `name` and a `description` of 1–1,024 characters.
Use single hyphens only between letters or digits, including when renaming.
A folder import includes files under `references/`, `assets/`, and `scripts/`.
Expand files to review text for secrets before sharing. Editing Markdown keeps
supporting files. Replacing or restoring a skill replaces the whole bundle.

- Each skill allows 32 supporting files, 256 KiB per file and 512 KiB total.
  References must be UTF-8 text up to 64 KiB. The integration limit is 2 MiB.
- Relative paths allow 240 characters and up to six components below the
  supporting directory. Each component allows 1–64 ASCII letters, digits,
  underscores, dots, or hyphens. Start with a letter, digit, or underscore.
  Trailing dots, hidden files, and nested agent instructions are rejected.

The importer rejects YAML aliases and merge keys, embedded hooks,
`allowed-tools` grants, and inline or fenced Claude Code dynamic context commands.
Ordinary Markdown code examples are preserved.

See [Shared instructions and skills](../surfaces.md#shared-instructions-and-skills)
for limits, naming rules, and file locations.

## Chat updates

Enable **Allow skill updates from chat** on a project **Agent context**
integration to let Chat propose edits to existing skills. A manager must
[approve each diff](../ai.md#review-an-assistant-edit) separately.
The setting defaults to off, including on copies and overrides. Managers can
[save a workflow as a new skill](../ai.md#save-a-workflow-as-a-skill) or edit
skills manually with it off.

## Configuration reference

<!--@include: ../partials/integrations/agent_context.md-->
