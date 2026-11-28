# Bugzilla Bug Dashboard

A lightweight local web dashboard that lists the bugs assigned to a given Bugzilla user, and lets you add your own priority, deadline and status note to each bug. All data is stored in a single XML file.

- No dependencies: Python 3.9+ standard library only.
- The interface is in English; bug content (summary, product, etc.) is shown exactly as it is in Bugzilla.
- Data is saved to XML automatically, loaded on every start, and can be exported and imported.

## Quick start

**Windows:** double-click `start.bat`.

**Any platform:**

```bash
python server.py
```

The dashboard opens at `http://127.0.0.1:8765` (the next free port is used if 8765 is taken, and the actual address is printed in the terminal). Press `Ctrl+C` in the terminal to stop it.

Options:

| Option | Description |
|---|---|
| `--port N` | First port to try (default `8765`) |
| `--no-browser` | Do not open a browser window |

### First-time setup

Fill in the settings bar at the top and click **Save & Refresh**:

| Field | Description |
|---|---|
| **Bugzilla URL** | Root address of your Bugzilla, for example `https://bugzilla.example.com`. Both `/rest/bug` and `/rest.cgi/bug` are tried automatically. |
| **Assignee (email)** | The user whose bugs should be listed, for example `test@test.test` |
| **API key (optional)** | A Bugzilla API key (Preferences → API Keys). Preferred way to log in. |
| **Username (optional)** | Your Bugzilla login name. Used only when no API key is set. |
| **Password (optional)** | Your Bugzilla password. Used only when no API key is set. |

If your Bugzilla requires login, provide either an API key or a username and password. Otherwise Bugzilla answers `You must log in before using this part of Bugzilla`.

On every later start the dashboard loads the saved data first, then refreshes from Bugzilla automatically. If Bugzilla cannot be reached, the last saved board is shown with an error message.

## Features

| Feature | Details |
|---|---|
| **Bug list** | All bugs assigned to the selected user, retrieved from the Bugzilla REST API (`/rest/bug`). Shown as a table with one row per bug. |
| **Bug row** | Bug ID, summary, status, resolution, product, component, severity, version, last change time and creation time. |
| **Bug ID link** | The ID in the first column opens the bug in Bugzilla in a new tab. |
| **Change history** | Click a title to expand a panel under the row with the bug's change history from Bugzilla (time, who, field, old value → new value). Click again to collapse. |
| **Priority** | Set per row: Critical (red), High (orange), Medium (blue), Low (grey). The row's left border and the bug ID use that colour. |
| **Deadline** | Set per bug. Open bugs whose deadline has passed get a red **Overdue** badge. |
| **Status note** | A free-text field per bug. It is saved automatically shortly after you stop typing, with the time of the last edit. |
| **Filters** | Buttons for All / Open / Resolved / Verified / Closed, each with a count, and a **Priority** dropdown (All / Critical / High / Medium / Low). The two filters combine. |
| **Sorting** | By priority, then deadline, then newest bug ID. |
| **Theme** | Light or dark, chosen in the **Theme** menu in the top bar and remembered by the browser. Without a saved choice the system setting is followed. |
| **XML database** | Saved automatically on every change. **Export XML** downloads it, **Import XML** loads a file and replaces the current data. |

New bugs start with a priority derived from Bugzilla's own priority (P1 → High, P2 and P3 → Medium, other P-levels → Low). After that the priority is yours: a refresh never overwrites it, the deadline or the note.

Bugs that are no longer returned by Bugzilla (for example after being reassigned) are hidden from the board but kept in the XML file, so nothing is lost if they come back.

## Files

| File | Purpose |
|---|---|
| `server.py` | Local web server: serves the page, queries Bugzilla, reads and writes the XML database. |
| `index.html` | Page structure. |
| `style.css` | Styling. |
| `app.js` | Page logic (rendering, editing, import and export). |
| `start.bat` | Windows launcher. |
| `data/bugs.xml` | The database. Created automatically on first save. |

## XML database format

```xml
<?xml version='1.0' encoding='utf-8'?>
<bugboard>
  <settings>
    <bugzilla_url>https://bugzilla.example.com</bugzilla_url>
    <assigned_to>test@test.test</assigned_to>
    <api_key></api_key>
    <username></username>
    <password></password>
  </settings>
  <last_refresh>2026-11-27T01:59:16Z</last_refresh>
  <bugs>
    <bug priority="Critical" deadline="2026-11-01" note="Waiting for QA" note_time="2026-11-27T01:59:15Z" id="2002" in_list="true">
      <summary>Fix login page</summary>
      <status>ASSIGNED</status>
      <resolution></resolution>
      <product>AudioApp</product>
      <component>UI</component>
      <assigned_to>test@test.test</assigned_to>
      <creation_time>2026-11-01T02:00:00Z</creation_time>
      <last_change_time>2026-11-26T10:00:00Z</last_change_time>
      <bug_severity>major</bug_severity>
      <version>1.0</version>
      <bugzilla_priority>P1</bugzilla_priority>
    </bug>
  </bugs>
</bugboard>
```

- The attributes of `<bug>` (`priority`, `deadline`, `note`, `note_time`) are what you edit in the dashboard.
- The child elements are a snapshot of the bug taken from Bugzilla at the last refresh. They let the board display without a connection.
- `bugzilla_priority` is Bugzilla's own priority, kept for reference only.
- `in_list="false"` marks a bug that is hidden because Bugzilla no longer returns it.

To move the dashboard to another machine, copy the files and the exported XML, then import it there.

## Notes and limitations

- The server listens on `127.0.0.1` only, so the dashboard is not reachable from other computers.
- The API key and the Bugzilla username and password are stored in plain text in the XML file and are included in exports. Remove them before sharing an exported file.
- Bugzilla must expose its REST API. A Bugzilla with a self-signed HTTPS certificate is not supported yet.
- If more than 1000 bugs match, only the first 1000 are loaded.
- Times are shown in your local time zone.
