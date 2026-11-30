---
"@audit/server": patch
---

Deleting a project, calendar or event, turning off the calendar feed, and bulk-deleting tasks now always finish what follows: leaving the deleted project, closing the dialog, hiding the feed link and clearing the task selection. Before, these were sometimes skipped when the list refreshed first.
