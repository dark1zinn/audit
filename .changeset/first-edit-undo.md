---
"@audit/server": patch
---

Undo works for the first change made to a doc whose blocks had no ids yet; before, that change could not be undone. The ids it gives the doc's blocks stay when it is undone, so links to them keep working.
