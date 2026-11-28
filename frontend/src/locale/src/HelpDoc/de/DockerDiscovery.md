## Docker-Erkennung

Auch ohne Einrichtung schlägt das Feld für den Ziel-Host Container vor, die ein Docker-Netzwerk
mit Nginx Proxy Manager teilen, sowie bereits verwendete Hosts.

Mit eingeschalteter **Docker-Erkennung** liest NPM zusätzlich die Docker-API. Das Feld für den
Ziel-Host listet dann deine Container mit Ports und Status. Wählst du einen Container mit
`npm.*`-Labels, füllt das die freien Felder eines neuen Proxy-Hosts aus: Domainnamen, Port,
Schema und die Schalter. Was du selbst eingetragen hast, wird nicht überschrieben, und
gespeichert wird erst, wenn du speicherst.

### 1. Einen Socket-Proxy-Container anlegen

Binde den Docker-Socket nicht in NPM ein: Zugriff darauf bedeutet Root-Zugriff auf deinen
Server, und `:ro` ändert daran nichts. Starte stattdessen einen kleinen Proxy, der nur das
Lesen von Containern und Netzwerken erlaubt. Mit Compose oder in der Weboberfläche deiner
Container-Verwaltung:

1. Einen Container aus dem Image `tecnativa/docker-socket-proxy` anlegen, z. B. mit dem Namen
   `socket-proxy`.
2. `/var/run/docker.sock` nach `/var/run/docker.sock` einbinden, schreibgeschützt.
3. Die Variablen `CONTAINERS=1` und `NETWORKS=1` setzen. Alles andere auf dem Standard lassen
   (verboten).
4. Keine Ports veröffentlichen. NPM erreicht den Proxy über ein Docker-Netzwerk.
5. Ihn in ein Netzwerk hängen, in dem auch der NPM-Container ist (oder eines anlegen und beide
   anhängen).
6. Optional: das Label `npm.hide=true` setzen, damit er nicht als Ziel-Host vorgeschlagen wird.

```yaml
services:
  socket-proxy:
    image: tecnativa/docker-socket-proxy
    restart: unless-stopped
    environment:
      CONTAINERS: 1
      NETWORKS: 1
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
    labels:
      npm.hide: "true"
    networks:
      - socket-proxy

networks:
  socket-proxy:
    internal: true
```

Hier muss NPM zusätzlich am Netzwerk `socket-proxy` hängen.

### 2. Zwei Variablen am NPM-Container setzen

```
NPM_DOCKER_DISCOVERY=true
DOCKER_HOST=tcp://socket-proxy:2375
```

In `DOCKER_HOST` den Namen deines Proxy-Containers eintragen. Danach den NPM-Container neu
starten (oder neu erstellen).

### 3. Optional: Labels an deinen Containern

```yaml
labels:
  npm.domain: "app.example.com, www.app.example.com"
  npm.port: "8080"
  npm.scheme: "http"
  npm.websocket: "true"
```

- `npm.domain`: Domainnamen, getrennt durch Kommas oder Leerzeichen
- `npm.port`: Ziel-Port
- `npm.scheme`: `http` oder `https`
- `npm.websocket`: „Websockets Support“
- `npm.block_exploits`: „Gängige Exploits blockieren“
- `npm.caching`: „Cache Assets“
- `npm.http2`: „HTTP/2 Support“, eingeschaltet sobald du ein Zertifikat wählst
- `npm.hide`: diesen Container nie vorschlagen (auch nicht im Netzwerk-Scan, solange die
  Docker-Erkennung funktioniert)
- `npm.path`: der benutzerdefinierte Pfad, unter dem der Container bereitgestellt werden will,
  zum Beispiel `/api/` der Domain seines Frontends (mit `npm.domain` auf diese Domain)
- `npm.forward_path`: der Pfad, der an den Container geht: `/` entfernt den Pfad der Location,
  ohne das Label geht der Anfragepfad unverändert weiter
- `npm.snippets`: Namen von Snippets für den Host (oder, mit `npm.path`, für seinen
  benutzerdefinierten Pfad), getrennt durch Kommas oder Leerzeichen. Nur für Admins: die
  Snippets müssen in NPM angelegt sein
- `npm.advanced_config`: nginx-Konfiguration für die erweiterte Konfiguration des Hosts (oder
  des Pfads). Nur wenn der Server `NPM_LABEL_ADVANCED_CONFIG=true` setzt (standardmäßig aus),
  nur für Admins, höchstens 16 KiB und nur einfache Anweisungen aus einer kurzen Liste von
  Direktiven: Antwort-Header (`add_header`, `more_set_headers`, `proxy_hide_header`, ...), Timeouts,
  `client_max_body_size`, Puffer, `proxy_redirect`, Cookies, `sub_filter`, `gzip` und `expires`.
  Keine Blöcke (`location`, `if`), keine Dateien oder Pfade, kein `proxy_pass` oder `auth_request`
  und keine Anfrage-Header an die App (`proxy_set_header`, `more_set_input_headers`): die setzt ein
  SSO-Snippet (`Remote-User`). SSO und alles andere gehört in ein Snippet

Schalter nehmen `true` oder `false`. Docker liest Labels beim Erstellen eines Containers,
also den Container nach einer Änderung neu erstellen und dann die Vorschläge aktualisieren.

Die Domainnamen werden nur eingetragen, wenn das Feld noch leer ist. Verwendet schon ein
anderer Host eine davon, ist der Container in der Liste markiert und die Domains bleiben weg.

Ein Container mit `npm.path` ist ein benutzerdefinierter Pfad des Hosts für seine
`npm.domain`, kein eigener Host: Seine Domains werden nie eingetragen und gelten nie als
„belegt“. In einem benutzerdefinierten Pfad gewählt, trägt er den Pfad (wenn leer) und den
Ziel-Pfad ein. Bei einem Host mit einer seiner Domains bietet der Reiter „Benutzerdefinierte
Pfade“ ihn als fertigen Pfad an, der sich mit einem Klick hinzufügen lässt.

Snippets und erweiterte Konfiguration aus Labels werden nur für Admins eingetragen, bei einem
neuen Host (oder in den benutzerdefinierten Pfad eines `npm.path`-Containers) und nur, wenn das
Feld noch leer ist. Namen, zu denen es kein Snippet gibt, werden als nicht verwendet angezeigt;
Snippets legt ein Admin auf der Seite „Snippets“ (Menü Hosts) an. Erweiterte Konfiguration aus
einem Label erscheint mit einer Warnung: prüfe sie vor dem Speichern, ohne dich wird nichts
gespeichert.

```yaml
labels:              # Single Sign-on über das Snippet „authelia“
  npm.domain: "app.example.com"
  npm.snippets: "authelia"
```

```yaml
labels:              # die API von app.example.com unter /api/, ohne das Präfix
  npm.domain: "app.example.com"
  npm.path: "/api/"
  npm.forward_path: "/"
  npm.port: "3000"
```

### Fehlersuche

Funktioniert die Erkennung nicht, zeigt die Vorschlagsliste den Grund. „Die Verbindung zur
Docker-API wurde abgelehnt“ heißt, unter der Adresse in `DOCKER_HOST` antwortet nichts (läuft der
Proxy, auf Port 2375?); „Der Hostname in DOCKER_HOST konnte nicht aufgelöst werden“ heißt, NPM und
der Proxy teilen kein Netzwerk oder der Name in `DOCKER_HOST` stimmt nicht.
„Die Docker-API hat die Anfrage abgelehnt“ heißt, der Proxy braucht `CONTAINERS=1` und `NETWORKS=1`.
Wenn du den Socket selbst einbindest und `PUID`/`PGID` setzt, kann NPM ihn meist nicht öffnen;
der Proxy umgeht das.

Mehr Details: [Upstream Discovery](https://nginxproxymanager.com/advanced-config/upstream-discovery)
