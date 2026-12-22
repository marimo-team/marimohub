---
description: Share a Google spreadsheet with a service account, preview a range and load a sheet into Python from a marimo notebook.
---

# Read Google Sheets in marimo notebooks

In your project, open [Integrations](../integrations.md#managing-integrations) → **Add integration** and choose **Google Sheets**.

Enable the Google Sheets API and share the spreadsheet with a dedicated service
account's `client_email` as a **Viewer**. Enter the spreadsheet ID from the URL
(between `/d/` and `/edit`) and the account's JSON key. Limit the account to this
spreadsheet because notebook code can use all permissions granted to the key.

**Test connection** checks access without listing Drive or reading cells.
In **Data**, select a grid tab. If the tab is renamed or deleted, choose another
tab from the refreshed list. After restoring access, click **Refresh**.
In full browsing mode, **Preview range** reads columns A–Z and up to 100 rows
below the header. Hub preserves blank cells and duplicate headers, displays
formatted values from Sheets, and treats formula-like text as plain text.
Because Sheets headers contain cell data, [profiles](../integrations.md#table-details) use
`column_1`, `column_2`, and so on for both selection and output.

**Open in Notebook** reads `A1:Z101` on the selected tab using the read-only
Sheets scope, regardless of the preview size.

## Configuration reference

<!--@include: ../partials/integrations/google_sheets.md-->
