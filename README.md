# Petri-Netz-Repository

Repository zum Erfassen, Klassifizieren und Abfragen von Petri-Netzen, ansteuerbar über das
[Model Context Protocol (MCP)](https://modelcontextprotocol.io). Später kommen eine grafische
Darstellungsschicht und eine Modellierungsschicht hinzu.

## Schnellstart

```bash
npm install
npm run build
npm test          # gegen eingebettetes PGlite
docker compose up -d
npm run test:pg   # gegen PostgreSQL (URL aus .env.test), je Testdatei ein temporäres Schema
```

### Als MCP-Server in Claude Code / Claude Desktop

Für dieses Repo ist der Server bereits in [.mcp.json](.mcp.json) eingetragen (eingebettete Datenbank unter `./data/pglite`).
Für Claude Desktop in `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "petrinet": {
      "command": "node",
      "args": ["C:/Pfad/zum/repo/packages/mcp-server/dist/main.js", "--pglite-dir", "C:/Pfad/zu/daten"]
    }
  }
}
```

### Speicher

| Modus | Konfiguration | Einsatz |
|---|---|---|
| PostgreSQL | `DATABASE_URL=postgres://…` oder `--database-url` | Produktion, große Datenmengen, mehrere Instanzen |
| PGlite (eingebettetes Postgres) | `PGLITE_DIR=./data/pglite` oder `--pglite-dir`, `memory` = flüchtig | Entwicklung, Tests, Einzelplatz |

Beide nutzen dasselbe Schema und dieselben Migrationen. PostgreSQL lokal: `docker compose up -d`.
Migrationen laufen beim Start automatisch (oder explizit: `npm run migrate`).

### Transporte

- `stdio` (Standard): für lokale Clients wie Claude Desktop/Code.
- `http`: `npm run mcp:http` → zustandsloser Streamable-HTTP-Endpunkt `http://127.0.0.1:3333/mcp`, Healthcheck `/health`.
  Optionen: `--port`, `--host`, `--allowed-hosts`. **Noch ohne Authentifizierung** – nur lokal oder hinter einem Gateway betreiben.

## MCP-Tools

| Bereich | Tools |
|---|---|
| Überblick | `describe_metamodel`, `define_net_type` |
| Netze | `create_net`, `get_net`, `list_nets`, `update_net_metadata`, `apply_net_changes`, `delete_net`, `list_net_elements`, `get_net_history`, `analyze_net` |
| Austausch | `import_pnml`, `export_pnml` |
| Metamodell | `define_meta_class`, `update_meta_class`, `get_meta_class`, `list_meta_classes`, `delete_meta_class` |
| Klassifikation | `classify`, `unclassify`, `get_classifications`, `find_classified` |

Beispiel-Operationen für `apply_net_changes`:

```json
[
  { "op": "addPlace", "id": "p3", "initialMarking": 1 },
  { "op": "addTransition", "id": "t2", "name": "Versand" },
  { "op": "addArc", "source": "p3", "target": "t2", "weight": 2 },
  { "op": "updatePlace", "id": "p1", "capacity": null },
  { "op": "removeNode", "id": "p0" }
]
```

## Struktur

```
packages/
  core/        Domänenmodell, Operationen, Validierung, Strukturanalyse, PNML   (keine I/O)
  store/       PostgreSQL/PGlite-Anbindung, Schema-Migrationen, Repositories
  mcp-server/  MCP-Tools, stdio- und HTTP-Transport
```

Details zu Architektur, Metamodell und Skalierung: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
