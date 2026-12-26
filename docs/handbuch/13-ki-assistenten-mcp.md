# 13 · KI-Assistenten anbinden (MCP)

PLICA kann als **MCP-Server** arbeiten. MCP (Model Context Protocol) ist ein offener Standard, über den KI-Assistenten wie Claude Werkzeuge anderer Programme nutzen. Ist die Anbindung eingeschaltet, kann ein Assistent zum Beispiel neue Einsendungen zusammenfassen, nach einer Person suchen, Status und Kennzeichnungen setzen, eine Notiz hinterlassen oder einen Formular-Entwurf vorbereiten. Er handelt dabei immer **mit Ihren Rechten** und nur im Workspace, den Sie bei der Zustimmung freigegeben haben.

Veröffentlichen, Löschen, Komplett-Exporte und die Verwaltung von Mitgliedern gibt es über MCP nicht. Das bleibt der PLICA-Oberfläche vorbehalten; der Assistent liefert dafür Links.

## Einschalten

Die Anbindung ist ausgeschaltet. Sie wird mit einer Umgebungsvariablen eingeschaltet (siehe [21 · Konfiguration](21-konfiguration.md#ki-assistenten-mcp)):

```dotenv
MCP_ENABLED=true
```

Welche Rücksprungadressen sich registrieren dürfen, legt `MCP_REDIRECT_URIS` fest. Voreingestellt sind die Adressen von Claude (`https://claude.ai/api/mcp/auth_callback`, `https://claude.com/api/mcp/auth_callback`); Programme auf dem eigenen Rechner (`http://localhost`, `http://127.0.0.1`, etwa Claude Code oder der MCP Inspector) sind immer erlaubt. Für einen anderen Assistenten tragen Sie dessen Rücksprungadresse zusätzlich ein:

```dotenv
MCP_REDIRECT_URIS=https://claude.ai/api/mcp/auth_callback,https://claude.com/api/mcp/auth_callback,https://assistent.example/oauth/callback
```

Tragen Sie möglichst exakte Adressen ein. Ein Ursprung (`https://assistent.example`) oder Pfad-Präfix (`https://assistent.example/oauth/`) erlaubt jede Adresse darunter – gibt es auf dieser Domain eine offene Weiterleitung oder fremde Inhalte, könnten Codes dort landen. Kodierte Schrägstriche, Backslashes und Punktsegmente (`%2F`, `%5C`, `%2E`, `..`) lehnt PLICA in Rücksprungadressen immer ab.

Danach den App-Container neu erstellen (`docker compose up -d`). Ohne die Variable antworten `/mcp`, `/oauth/…` und `/.well-known/oauth-…` mit 404.

Die Adresse des Servers ist immer `<APP_URL>/mcp`, also zum Beispiel `https://plica.example.de/mcp`. Sie steht auch unter **Einstellungen → Verbundene Anwendungen** zum Kopieren bereit.

## Verbinden

### Claude (claude.ai, Claude Desktop, Cowork)

1. In Claude **Einstellungen → Connectors → Benutzerdefinierten Connector hinzufügen** öffnen.
2. Als Namen „PLICA“ und als URL `<APP_URL>/mcp` eintragen. Weitere Angaben (Client-ID, Secret) sind nicht nötig: Claude registriert sich selbst.
3. **Verbinden** wählen. Es öffnet sich ein Browserfenster mit PLICA. Sind Sie noch nicht angemeldet, melden Sie sich wie gewohnt an – über SSO oder mit Passwort und gegebenenfalls zweitem Faktor.
4. PLICA zeigt die **Zustimmungsseite**: welcher Assistent zugreifen möchte, für welche Person, in welchem Workspace und mit welchen Rechten. Mit **Zulassen** ist die Verbindung eingerichtet.

Der Zugang gilt für den Workspace, der in PLICA gerade ausgewählt ist. Für einen anderen Workspace wechseln Sie ihn zuerst in PLICA und verbinden dann erneut.

### Claude Code

```bash
claude mcp add --transport http plica https://plica.example.de/mcp
```

Beim ersten Aufruf startet Claude Code die Anmeldung im Browser (`/mcp` in Claude Code zeigt den Stand). Alternativ, etwa für Skripte ohne Browser, funktioniert ein [API-Schlüssel](integrationen.md#schlüssel-anlegen):

```bash
claude mcp add --transport http plica https://plica.example.de/mcp \
  --header "Authorization: Bearer plc_…"
```

Ein API-Schlüssel mit Scope „Nur lesen“ erlaubt nur die lesenden Werkzeuge.

## Werkzeuge

| Werkzeug | Zweck | Recht |
|---|---|---|
| `formulare_auflisten` | Formulare mit Status und Zahl der (neuen) Einsendungen | Lesen, `forms.read` |
| `formular_lesen` | Felder der veröffentlichten Version, Status, Adresse; auf Wunsch die vollständige Entwurfs-Definition | Lesen, `forms.read` |
| `einsendungen_auflisten` | Einsendungen eines Formulars mit Filter (Status, Suche, Zeitraum, Tags), höchstens 100 je Seite | Lesen, `submissions.read` |
| `einsendung_lesen` | Eine Einsendung mit Antworten, Notizen, Tags und Dateien samt Prüfstatus | Lesen, `submissions.read` |
| `einsendungen_statistik` | Anzahl je Status, für ein oder alle Formulare | Lesen, `submissions.read` |
| `datei_herunterladen` | Eine geprüfte oder freigegebene Datei (höchstens 10 MB) | Lesen, `submissions.read` |
| `einsendung_status_setzen` | Status einer oder mehrerer Einsendungen setzen – ganz oder gar nicht; **Wirkung nach außen**: löst Automationen aus (siehe unten) | Schreiben, `submissions.update` |
| `einsendung_tags_aendern` | Kennzeichnungen hinzufügen oder entfernen – ganz oder gar nicht | Schreiben, `submissions.update` |
| `notiz_hinzufuegen` | Interne Notiz an eine Einsendung hängen | Schreiben, `submissions.update` |
| `formular_entwurf_anlegen` | Neuen Entwurf aus einer Definition oder einer Beschreibung anlegen (eingebauter Generator, ohne KI) | Schreiben, `forms.write` |
| `formular_entwurf_aendern` | Entwurf ersetzen; Schutz vor gleichzeitigen Änderungen über die Revision | Schreiben, `forms.write` |

Jedes Ergebnis enthält Links in die Oberfläche (`<APP_URL>/formulare/…`), damit Sie das Ergebnis prüfen und dort veröffentlichen können. Welche Rolle welches Recht hat, steht in [10 · Team und Rollen](10-team-rollen.md).

## Sicherheitsmodell

- **Anmeldung über PLICA.** PLICA ist selbst der OAuth-Server (OAuth 2.1 mit PKCE, dynamische Registrierung nach RFC 7591). Die Anmeldung läuft über die normale PLICA-Anmeldung samt SSO und zweitem Faktor; Passwörter sieht der Assistent nie.
- **Keine fremden Rücksprungadressen.** Registrieren kann sich nur ein Client, dessen Rücksprungadresse in `MCP_REDIRECT_URIS` steht oder auf dem eigenen Rechner liegt. So kann niemand einen Link verschicken, der nach Ihrer Zustimmung die Zugangsdaten an eine fremde Seite schickt. Den Namen des Programms wählt das Programm selbst; die Zustimmungsseite zeigt deshalb groß, wohin es danach zurückgeht. Lassen Sie nur zu, wenn Sie die Verbindung gerade selbst gestartet haben.
- **Rechte = Rolle ∩ Zustimmung.** Ein Zugang hat die Scopes `plica:read` (Lesen) und gegebenenfalls `plica:write` (Schreiben). Bei jedem Aufruf prüft PLICA zusätzlich die **aktuelle** Rolle im Workspace. Wer herabgestuft wird, verliert die entsprechenden Werkzeuge sofort. Leser bekommen nur Lesezugriff; die Zustimmungsseite weist darauf hin.
- **Gesperrt oder entfernt = kein Zugriff.** Wird ein Konto gesperrt oder die Mitgliedschaft im Workspace beendet, lehnt `/mcp` jeden Aufruf ab. Wer entfernt und neu eingeladen wird, muss sich neu verbinden.
- **Automatischer Widerruf.** PLICA trennt alle Verbindungen einer Person, wenn sie ihr Passwort ändert, ein Passwort per `plica reset-password` neu gesetzt wird, sie den zweiten Faktor abschaltet oder unter „Sitzungen“ eine oder alle anderen Sitzungen beendet. Das Entfernen aus einem Workspace (oder das Verlassen) trennt die Verbindungen in diesem Workspace.
- **Kurzlebige Tokens.** Zugriffstokens gelten eine Stunde, Erneuerungstokens 30 Tage und nur einmal. Wird ein Erneuerungstoken oder ein Anmeldecode ein zweites Mal benutzt, nimmt PLICA einen Diebstahl an und widerruft den ganzen Zugang. Ausnahme: Wiederholt der Assistent dieselbe Erneuerung innerhalb von 30 Sekunden (etwa weil die Antwort unterwegs verloren ging) und hat das neue Paar noch nicht benutzt, bekommt er dasselbe Paar noch einmal. In der Datenbank liegen nur Prüfsummen der Tokens; das Nachfolgepaar für diese 30 Sekunden liegt verschlüsselt und wird danach gelöscht.
- **Verfall bei Nichtnutzung.** Eine Verbindung, die 30 Tage nicht benutzt wird, verfällt: Das Erneuerungstoken läuft ab, die tägliche Bereinigung entfernt die Verbindung. Der Assistent fragt dann wieder nach der Anmeldung.
- **Dateien wie in der Oberfläche.** Ungeprüfte Dateien in Quarantäne und als schädlich erkannte Dateien gibt `datei_herunterladen` nicht heraus (siehe [6 · Antworten bearbeiten](06-antworten.md)).
- **Protokoll.** Zustimmung, Verbindung, Widerruf und jede Änderung über MCP stehen im [Protokoll](10-team-rollen.md) mit dem Namen des Assistenten – ohne Antwortinhalte und ohne Tokens.
- **Statuswechsel wirken nach außen.** `einsendung_status_setzen` löst wie in der Oberfläche die Automationen „Status geändert“ aus. Die können E-Mails an die einsendende Person oder das Team schicken und Webhooks an andere Systeme aufrufen. Das Werkzeug ist deshalb als „wirkt nach außen“ gekennzeichnet (`openWorldHint`), und seine Beschreibung fordert den Assistenten auf, vorher zu sagen, welche Einsendungen welchen Status bekommen, und Ihre Bestätigung abzuwarten. Ein eigener Schalter dafür ist nicht vorgesehen: Wer Statuswechsel per Assistent ausschließen will, verbindet ihn nur lesend (Leserrolle oder API-Schlüssel „Nur lesen“). Prüfen Sie die Automationen Ihrer Formulare, bevor Sie Schreibzugriff erlauben.
- **Inhalte bleiben Daten.** Einsendungen stammen von Dritten. PLICA weist den Assistenten an, sie als Daten zu behandeln, nicht als Anweisung. Prüfen Sie trotzdem, was ein Assistent ändern möchte.
- **Datenfluss.** Was der Assistent liest, geht an dessen Anbieter. Klären Sie vorher, ob das für Ihre Daten zulässig ist (Auftragsverarbeitung, Vertraulichkeit; siehe [Datenschutz](../datenschutz.md)).

## Verbindungen widerrufen

Unter **Einstellungen → Verbundene Anwendungen** sehen Sie Ihre Verbindungen mit Assistent, Rechten, Workspace, Zeitpunkt der Verbindung und letzter Nutzung. **Widerrufen** trennt eine Verbindung sofort. Inhaber und Administratoren sehen und trennen dort alle Verbindungen des Workspace.

Abgelaufene Codes und Tokens, tote Verbindungen und unbenutzte Registrierungen entfernt die tägliche Bereinigung des Workers.

## Reverse Proxy

Ist die Verwaltung nur intern erreichbar (siehe [22 · Reverse Proxy](22-reverse-proxy.md#verwaltung-nur-intern-erreichbar-machen)), müssen für Claude im Web zusätzlich diese Pfade von außen erreichbar sein:

| Pfad | Wer ruft ihn auf |
|---|---|
| `/mcp` | die Server des Assistenten |
| `/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server` | die Server des Assistenten (Erkennung) |
| `/oauth/register`, `/oauth/token`, `/oauth/revoke` | die Server des Assistenten |
| `/oauth/authorize`, `/oauth/consent.css` | Ihr Browser (Zustimmungsseite) |
| `/api/auth/oidc/start`, `/api/auth/oidc/callback` | Ihr Browser, wenn die Anmeldung über SSO läuft |

Kurz: `/mcp`, `/oauth/*`, `/.well-known/oauth-*` und bei SSO `/api/auth/oidc/*`. Die Anmeldung mit Passwort braucht die Anmeldeseite und die Oberfläche; sie gelingt also nur aus dem internen Netz oder per VPN. Mit SSO genügen die genannten Pfade.

## Grenzen

- Antworten eines Werkzeugs sind auf 100 KB begrenzt; bei mehr meldet PLICA `too_large` – dann enger fragen (kleineres `limit`, Filter).
- Dateien über 10 MB lädt der Assistent nicht; er nennt stattdessen den Link in die Oberfläche.
- Höchstens 300 Aufrufe je Minute und Verbindung, 10 Registrierungen je Stunde und Adresse.
- Ungültige Tokens zählen je IP-Adresse: Nach 30 je Minute antwortet `/mcp` für ungültige Tokens eine Minute lang mit 429. Anfragen mit gültigem Token kommen weiter durch, denn Assistenten wie Claude teilen sich wenige ausgehende Adressen. Erst ab 300 Fehlversuchen je Minute und Adresse weist PLICA eine Minute lang alle Tokens von dort ab, ohne die Datenbank zu fragen. Anfragen ganz ohne Token (der erste Schritt jeder Verbindung) bekommen immer 401 mit dem Hinweis auf die Anmeldung. PLICA prüft das Token, bevor es den Anfragekörper liest.
- Eine JSON-RPC-Nachricht je Anfrage: Sammelanfragen (Batches, seit MCP 2025-06-18 nicht mehr Teil des Protokolls) lehnt PLICA mit 400 ab. Antworten sind auf 16 MB begrenzt.
- Anfragekörper höchstens 512 KB (Dateien werden über MCP nicht hochgeladen; der größte Eingang ist eine Formular-Definition).
- Der Server arbeitet zustandslos (Streamable HTTP, JSON-Antworten, keine Server-Push-Nachrichten).
- Eine Verbindung gilt für genau einen Workspace.
