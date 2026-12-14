# Architektur

## Schichten

```
 ┌──────────────────────────┐   später: ┌──────────────────┐ ┌────────────────────┐
 │ MCP-Server (stdio/HTTP)  │           │ Grafik-Schicht   │ │ Modellierungs-     │
 │ packages/mcp-server      │           │ (Web-UI)         │ │ schicht            │
 └────────────┬─────────────┘           └────────┬─────────┘ └─────────┬──────────┘
              │                                  │                     │
              ▼                                  ▼                     ▼
 ┌──────────────────────────────────────────────────────────────────────────────┐
 │ store: NetRepository, MetaModelRepository  (Anwendungsschicht, Transaktionen)│
 └────────────┬─────────────────────────────────────────────────────────────────┘
              ▼
 ┌──────────────────────────┐   ┌───────────────────────────────────────────────┐
 │ core: Modell, Operationen│   │ PostgreSQL (Produktion) / PGlite (eingebettet)│
 │ Analyse, PNML – rein     │   └───────────────────────────────────────────────┘
 └──────────────────────────┘
```

- **core** ist frei von I/O und damit in Server, Browser (Grafik-/Modellierungsschicht) und Tests nutzbar.
  Alle Schreibvorgänge laufen über `applyOperations`: dieselbe Logik wird später der grafische Editor verwenden.
- **store** kapselt die Datenbank hinter einer schmalen `Database`-Schnittstelle (`query`, `transaction`).
- **mcp-server** ist ein dünner Adapter. Eine spätere REST/GraphQL-API für die Web-UI setzt ebenfalls direkt auf `store` auf.

## Metamodell (zweistufig)

1. **Fester Kern**
   - *Netztyp* (`pt`, `en`, `colored`, `timed`, `stochastic`, erweiterbar über `define_net_type`).
   - *Strukturklassen*: werden bei jedem Schreibvorgang automatisch berechnet und materialisiert:
     `ordinary`, `pure`, `state_machine`, `marked_graph`, `free_choice`, `extended_free_choice`,
     `asymmetric_choice`, `workflow_net`, `connected`, `strongly_connected`, `acyclic`, `uses_*_arcs`.
2. **Frei definierbares Domänen-Metamodell**
   - *Metaklassen* mit Schlüssel, Vererbung (`parentKey`), Zielart (`net | place | transition | arc`),
     `abstract`-Flag und **JSON Schema** für Attribute. Unterklassen erben die Zielart, Schemata werden per `allOf` kombiniert.
   - *Klassifikationen* ordnen ein Netz oder ein einzelnes Element einer Metaklasse zu, mit validierten Attributen.
   - Schemaänderungen werden gegen bestehende Klassifikationen geprüft und bei Verstößen abgelehnt.

## Datenmodell

| Tabelle | Inhalt |
|---|---|
| `nets` | Metadaten, Labels, Properties (JSONB), materialisierte Strukturklassen und Kennzahlen, Version |
| `nodes` | Stellen und Transitionen, PK `(net_id, id)` |
| `arcs` | Kanten mit FK auf `nodes` (Quelle/Ziel), Gewicht, Art (normal/inhibitor/reset/read) |
| `net_changes` | Änderungsprotokoll: Operationen je Version |
| `net_types`, `meta_classes`, `classifications` | Metamodell |

## Skalierungsentscheidungen

- **Normalisierte Elemente** statt eines JSON-Blobs pro Netz: netzübergreifende Abfragen, Delta-Schreibzugriffe, Paging großer Netze.
- **UUIDv7** als Netz-ID: zeitlich sortiert, dadurch gute B-Tree-Lokalität und Keyset-Pagination ohne `OFFSET`.
- **Materialisierte abgeleitete Daten** (Strukturklassen, Zähler) mit GIN-/B-Tree-Indizes: Filter ohne Neuberechnung.
- **Bulk-Writes** über `jsonb_to_recordset` in Blöcken à 5000 Zeilen; nur das Delta wird geschrieben.
- **Optimistische Sperre** (`expectedVersion`) plus `SELECT … FOR UPDATE` je Netz: parallele Schreiber auf verschiedenen Netzen blockieren sich nicht.
- **Zustandsloser HTTP-Transport**: beliebig viele Server-Instanzen hinter einem Load-Balancer, gemeinsamer PostgreSQL.
- **Volltextsuche** über generierte `tsvector`-Spalte, JSON-Containment-Suche (`@>`) auf Properties und Klassifikationsattributen.

### Bekannte Grenzen und nächste Schritte

- Ein Schreibvorgang lädt den Netzinhalt vollständig (für Validierung und Analyse). Ausreichend bis zu einigen 100.000 Elementen pro Netz;
  darüber: inkrementelle Analyse bzw. asynchrone Neuberechnung über eine Job-Queue.
- Historie speichert Operationen, keine Snapshots: Rekonstruktion alter Stände erfordert Replay. Bei Bedarf periodische Snapshots ergänzen.
- Mandantenfähigkeit (`workspace_id`) und Authentifizierung (OAuth am HTTP-Transport) sind noch nicht umgesetzt; `workspace_id` wäre auch der natürliche Partitionierungsschlüssel.
- Hierarchische Netze (PNML-Seiten, Subnetze) werden beim Import flachgeklopft.
- Für die Grafik-Schicht ist `graphics` (Position) an Knoten und Kanten bereits vorhanden; mehrere Ansichten pro Netz erfordern eine eigene `layouts`-Tabelle.
