# Änderungsprotokoll

Alle nennenswerten Änderungen an PLICA stehen in dieser Datei. Das Format folgt
[Keep a Changelog](https://keepachangelog.com/de/1.1.0/), die Versionen folgen
[Semantic Versioning](https://semver.org/lang/de/).

## [Unveröffentlicht]

## [0.2.0] – 2026-12-26

### Neu

- **KI-Assistenten anbinden (MCP):** PLICA arbeitet auf Wunsch als MCP-Server unter `<APP_URL>/mcp`, etwa für Claude als benutzerdefinierten Connector oder für Claude Code. Eingeschaltet wird die Anbindung mit `MCP_ENABLED=true`; ohne die Variable liefern alle zugehörigen Pfade 404. Handbuch: [Kapitel 13](docs/handbuch/13-ki-assistenten-mcp.md).
  - Eingebauter OAuth-2.1-Server mit Discovery (RFC 9728, RFC 8414), dynamischer Registrierung öffentlicher Clients (RFC 7591), PKCE S256, rotierenden Erneuerungstokens und Widerruf (RFC 7009). Die Anmeldung läuft über die normale PLICA-Anmeldung samt SSO und zweitem Faktor, danach folgt eine Zustimmungsseite.
  - Elf Werkzeuge: Formulare, Einsendungen, Statistik und geprüfte Dateien lesen (`plica:read`); Status, Kennzeichnungen und Notizen setzen sowie Formular-Entwürfe anlegen und ändern (`plica:write`). Kein Veröffentlichen, Löschen oder Export.
  - Rechte bei jedem Aufruf: aktuelle Rolle im Workspace ∩ Zustimmung. Auch API-Schlüssel (`plc_…`) funktionieren auf `/mcp`.
  - Einstellungen → **Verbundene Anwendungen**: Verbindungen ansehen und widerrufen.
  - Verbindungen werden automatisch getrennt bei Passwortwechsel oder -reset, Abschalten des zweiten Faktors, Beenden von Sitzungen und Entfernen aus dem Workspace; nach 30 Tagen ohne Nutzung verfallen sie.
  - `MCP_REDIRECT_URIS` legt fest, welche Rücksprungadressen sich registrieren dürfen (Standard: die Adressen von Claude; `http://localhost` und `http://127.0.0.1` immer).
  - Protokolleinträge für Zustimmung, Verbindung, Widerruf und jede Änderung über MCP.
  - Statuswechsel über den Assistenten sind als Wirkung nach außen gekennzeichnet: Sie können Automationen mit E-Mails und Webhooks auslösen; der Assistent soll vorher nachfragen.
  - Schutz gegen Missbrauch: eine JSON-RPC-Nachricht je Anfrage, Antworten bis 16 MB, Anfragen bis 512 KB, ungültige Tokens werden je IP begrenzt.
  - Migration `0003_oauth_mcp` (nur neue Tabellen).
- Testsuite: `E2E_PORT` wählt einen anderen Port für `pnpm test:e2e`.

### Geändert

- Status- und Kennzeichnungsänderungen für mehrere Antworten gelten jetzt ganz oder gar nicht (eine Transaktion); eine Notiz und ihr Verlaufseintrag werden gemeinsam gespeichert.
- Formular- und JSON-Körper der OAuth-Endpunkte werden gestreamt begrenzt gelesen.

[Unveröffentlicht]: https://github.com/PBaumfalk/Plica/commits/main
[0.2.0]: https://github.com/PBaumfalk/Plica/tags
