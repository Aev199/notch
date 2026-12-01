# Project workspace UX

Papka owns the project registry. Notch selects by stable local ID, searches by name or path, displays the actual destination (local or project folder), prevents repeated submissions, and keeps the existing capture and animation behavior. Inbox format 1 is unchanged. Project IDs are local to a Papka profile, not global object identifiers. Other engineering applications may adopt the same picker contract later. No project passport writes are added here.

Papka's optional `active-project.json` (format 1, project_id nullable) is read when opening the picker. Valid active ID takes priority over last successful destination; explicit selection remains unchanged until closing. Legacy Papka works without this file. No automatic sending or project switching.
