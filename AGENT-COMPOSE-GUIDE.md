# Compose guide for agents: making containers discoverable

This guide is for AI agents (and humans) who write `docker-compose.yml` files for services that are
published through **this fork** of Nginx Proxy Manager. Follow it and each new container shows up in
NPM's forward-host picker with the right host, port, scheme, domains and options already filled in.

> This file exists only in the fork (`Pixelplanet/nginx-proxy-manager`, branch `ux/resilient-locations`).
> The features it describes are in the upstream PRs #6018–#6021 and are not in an official NPM release yet.
> Image: `ghcr.io/pixelplanet/nginx-proxy-manager:ux-resilient-locations`.

## How discovery works (read this first)

- NPM only lists containers that are **running** and share at least one **Docker network** with the NPM
  container. A container on a network NPM isn't on is invisible, labels or not.
- Labels **do not create proxy hosts by themselves**. A user opens *Add Proxy Host* (or *Edit*), picks
  the container in the *Forward Hostname / IP* field, and NPM fills in the form from the labels. The
  user still saves.
- NPM fills only fields that are still empty or untouched. It never overwrites what the user typed. If
  another host already uses the label's domain, the domain is not filled and the dropdown shows a
  "domain in use" badge.
- NPM reaches the container **over the shared network by its container name**, so every port in a label
  is the port **inside the container**, never a port published on the host.
- Labels are read when the container is created. After changing labels, recreate the container
  (`docker compose up -d`) and use the refresh button in the picker.
- Each container is listed under its container name. With Compose it is also listed under its
  **service name**, and both entries carry the same labels.

## Labels

All labels are optional. Values are strings in YAML, so quote them.

| Label | Value | Effect when the container is picked |
|---|---|---|
| `npm.domain` | Domain names, separated by commas and/or spaces, e.g. `"app.example.com, www.app.example.com"` | Fills *Domain Names* on a new host. Names are lower-cased. A wildcard is allowed only as a leading `*.` in front of at least two labels (`*.example.com`, not `*.com`). Invalid names are dropped and shown as "ignored". At most 100 names. |
| `npm.port` | Container port, `1`–`65535` | Fills *Forward Port*. **Set this whenever the container exposes more than one port**: without it, NPM only guesses when there is exactly one exposed TCP port. |
| `npm.scheme` | `http` or `https` | Fills *Scheme*. Without it NPM uses `https` for port 443 or 8443 and `http` otherwise. Use `https` only if the app itself serves TLS on that port. |
| `npm.websocket` | boolean | Turns on *Websockets Support* (new host only). |
| `npm.block_exploits` | boolean | Turns on *Block Common Exploits* (new host only). |
| `npm.caching` | boolean | Turns on *Cache Assets* (new host only). |
| `npm.http2` | boolean | Turns on *HTTP/2 Support* once the user picks a certificate (HTTP/2 needs one). |
| `npm.path` | Custom location path, e.g. `"/api/"` | The container is a **custom location** of the host for its `npm.domain`, not a host of its own: NPM offers it as a ready-made location on that host (*Custom Locations* tab, "Add"), and picking it in a location card fills the path. Its domains are never filled into *Domain Names* and never count as "domain in use". Checked like the location path field (no spaces, `;`, `{`, `}`, quotes or `#`; modifiers like `^~ /static/` are allowed); an invalid value is dropped and shown under the container. |
| `npm.forward_path` | Path sent to the container, e.g. `"/"` | Only with `npm.path`. `"/"` strips the location path (`/api/orders` arrives as `/orders`); leave it out to pass the request path unchanged (`/api/orders` arrives as `/api/orders`). |
| `npm.snippets` | Snippet names, separated by commas and/or spaces, e.g. `"authelia"` | Fills the host's *Snippets* (for a container with `npm.path`: the custom location's) when an **admin** picks it on a new host. A snippet is named nginx config (e.g. SSO through Authelia/Authentik) that an NPM admin creates under *Hosts > Snippets*; **the label only names it, it must already exist in NPM**. Unknown or invalid names are shown as "ignored". Users who aren't admins get a hint that an admin has to add the snippets. |
| `npm.advanced_config` | Raw nginx config | **Off unless the NPM server sets `NPM_LABEL_ADVANCED_CONFIG=true`** (default off). Then an admin who picks the container gets it pre-filled into the host's (or, with `npm.path`, the location's) *Advanced* config if that is empty, with a "review before saving" banner. Limited to an **allowlist** of plain statements (`name value;`, no blocks such as `location` or `if`): `proxy_hide_header`, `proxy_pass_header`, `add_header`, `more_set_headers`, `more_clear_headers`, `client_max_body_size`, `client_body_buffer_size`, `proxy_buffering`, `proxy_request_buffering`, `proxy_buffer_size`, `proxy_buffers`, `proxy_busy_buffers_size`, `proxy_read_timeout`, `proxy_send_timeout`, `proxy_connect_timeout`, `proxy_http_version`, `proxy_ssl_server_name`, `proxy_redirect`, `proxy_cookie_path`, `proxy_cookie_domain`, `proxy_cookie_flags`, `sub_filter`, `sub_filter_once`, `sub_filter_types`, `gzip`, `gzip_types`, `expires`. Anything else (files/paths, `alias`/`root`, `include`, `proxy_pass`, `auth_request`, WebDAV, Lua, ...) and anything over 16 KiB is refused, also request headers to the app (`proxy_set_header`, `more_set_input_headers`, `more_clear_input_headers`: an SSO snippet sets `Remote-User` etc., a label could add its own value); the first refused directive is shown under the container. SSO and everything else go through snippets (`npm.snippets`). |
| `npm.hide` | boolean | Never suggest this container. It is also left out of the network DNS discovery, as long as Docker discovery works (DNS discovery alone can't read labels). Use it for databases, caches, the socket proxy and other internal services. |

Booleans accept `true`/`false`, `yes`/`no`, `on`/`off` and `1`/`0` (any case). Anything else counts as
unset.

## Rules for writing compose files

1. **Put every web-facing service on NPM's proxy network.** Use one shared, external network, e.g.
   `proxy`, created once with `docker network create proxy`. Internal-only services (databases) should
   stay on a private network of the stack instead, or carry `npm.hide: "true"`.
2. **Don't publish the web port on the host** (`ports:`) just for NPM. NPM talks to the container over
   the network. Only publish ports that something outside Docker really needs.
3. **Always set `npm.port`** to the port the app listens on inside the container, unless the image
   exposes exactly one port.
4. **Set `npm.scheme: "https"` only for apps that serve TLS themselves** (some images listen on 443
   with a self-signed certificate). NPM terminates TLS for the browser either way.
5. **Set `npm.domain`** to the domain(s) whose DNS points at NPM. Leave it out if the domain isn't known
   yet; the user can type it.
6. **Set `npm.websocket: "true"`** for apps that use websockets (chat, dashboards, code editors, most
   admin UIs with live updates).
7. **Give containers stable names.** `container_name:` (or the Compose service name) becomes the
   forward host. Renaming a container later breaks hosts that point at the old name.
8. **Label internal helpers with `npm.hide: "true"`** if they share the proxy network (databases,
   Redis, workers, socket proxy).
9. **Frontend and API on one domain: give both the same `npm.domain`, and the API `npm.path`.** The
   container serving `/` gets the usual host labels; the one that lives under a path gets `npm.path` (and
   `npm.forward_path: "/"` if it expects requests without the prefix, i.e. its routes start at `/`; leave
   it out if its routes already start with the prefix, e.g. `/api/...`). Never give the API its own domain
   just to make it discoverable, and never set `npm.path: "/"` (that is the proxy host itself). Check the
   app's base path before choosing: a backend mounted at `/api` in its own code needs the prefix kept.
10. **Apps behind SSO: use `npm.snippets`, not `npm.advanced_config`.** Ask the NPM admin which snippet
    names exist (e.g. `authelia`) and name them in `npm.snippets`. Don't invent snippet names and don't
    copy auth config into `npm.advanced_config`: it is usually switched off, never applied without an
    admin's review, and a shared snippet keeps every app on the same, tested auth setup. To protect only a
    part of an app (e.g. `/admin`), put that part in its own container with `npm.path` and `npm.snippets`,
    or ask the admin to put the snippet on that custom location.
    NPM fails closed: a host whose snippet no longer exists answers every request with 503 (a custom
    location with a missing snippet answers 503 on its own), so a removed snippet never exposes the app
    without its login; the host shows an error until an admin restores the snippet or takes it off. A
    host's snippets cover the whole host (every custom location and the cached assets too), so anything
    on that host is behind the login; an app part that must stay public (e.g. a token API) needs its own
    host, or the snippet on the protected custom locations only. Locations written into the host's
    advanced config can't be covered: NPM refuses host snippets there (use custom locations instead).
11. **The app behind SSO trusts the `Remote-User` header** (or whatever the snippet sets). Snippets protect
    the paths of the host they are on, **not the app**: any other proxy host that forwards to the same
    container (also one a non-admin NPM user creates, or one you add for an API or a second domain) has no
    login and forwards a client-sent `Remote-User: admin` unchanged. So:
    - make the app reachable only through NPM: no `ports:`, and put it on a network only NPM and the app
      share (not a big shared network other containers sit on, they could send the header directly);
    - give it exactly one proxy host (the one with the snippet); don't label a second domain or path for it
      without the snippet. If another host must reach it, ask the NPM admin to clear the header there
      (a snippet with the location part `proxy_set_header Remote-User "";`, one line per header the app
      trusts, or the same line in that host's advanced config);
    - if the app has a trusted-proxy or shared-secret setting for the header, use it.

## Example

```yaml
services:
  wiki:
    image: requarks/wiki:2
    container_name: wiki
    restart: unless-stopped
    environment:
      DB_TYPE: postgres
      DB_HOST: wiki-db
      DB_PORT: "5432"
      DB_USER: wiki
      DB_PASS: change-me
      DB_NAME: wiki
    networks: [proxy, wiki-internal]
    labels:
      npm.domain: "wiki.example.com"
      npm.port: "3000"
      npm.scheme: "http"
      npm.websocket: "true"
      npm.block_exploits: "true"
      npm.http2: "true"

  wiki-db:
    image: postgres:16
    container_name: wiki-db
    restart: unless-stopped
    environment:
      POSTGRES_USER: wiki
      POSTGRES_PASSWORD: change-me
      POSTGRES_DB: wiki
    networks: [wiki-internal]   # not on the proxy network, so NPM never sees it

networks:
  proxy:
    external: true              # the network NPM is on
  wiki-internal: {}
```

An app that listens on several ports and serves TLS itself:

```yaml
  nextcloud:
    image: lscr.io/linuxserver/nextcloud:latest
    container_name: nextcloud
    networks: [proxy]
    labels:
      npm.domain: "cloud.example.com"
      npm.port: "443"           # the container port, not a host port such as 444
      npm.scheme: "https"
      npm.http2: "true"
```

A frontend and its API on one domain. Two typical cases: the landing page's donation service has its
routes at `/` (so `/api/` is stripped), the shop's backend has its routes under `/api/` (so the prefix is
kept):

```yaml
services:
  landing:                      # proxy host lasertools.example.com -> landing:80
    image: example/landing
    container_name: landing
    networks: [proxy]
    labels:
      npm.domain: "lasertools.example.com"
      npm.port: "80"
      npm.block_exploits: "true"

  donations:                    # custom location /api/ -> donations:3000/, /api/donate arrives as /donate
    image: example/donation-tracker
    container_name: donations
    networks: [proxy]
    labels:
      npm.domain: "lasertools.example.com"
      npm.path: "/api/"
      npm.forward_path: "/"
      npm.port: "3000"

  shop-web:                     # proxy host shop.example.com -> shop-web:8080
    image: example/shop-web
    container_name: shop-web
    networks: [proxy]
    labels:
      npm.domain: "shop.example.com"
      npm.port: "8080"
      npm.websocket: "true"

  shop-api:                     # custom location /api/ -> shop-api:5000, /api/cart arrives as /api/cart
    image: example/shop-api
    container_name: shop-api
    networks: [proxy]
    labels:
      npm.domain: "shop.example.com"
      npm.path: "/api/"         # no npm.forward_path: the backend's routes start with /api/
      npm.port: "5000"

networks:
  proxy:
    external: true
```

The user creates the proxy host by picking `landing` (or `shop-web`); the *Custom Locations* tab then
offers `/api/ → http://donations:3000/` (or `/api/ → http://shop-api:5000`) with an *Add* button. Picking
the API container as the main forward host still works but shows a hint to add it as a location instead.

### Example: an app behind SSO (Authelia)

An NPM admin has created a snippet named `authelia` once (*Hosts > Snippets*; see
<https://github.com/Pixelplanet/nginx-proxy-manager/blob/fork/extras/docs/src/advanced-config/snippets.md>).
Its server part holds the internal location the auth check goes to (`location ^~ /internal/authelia/authz`:
NPM only accepts `^~`, `=` or named locations there, a plain prefix one could be caught by a regex location of
the host), its location part the `auth_request` lines: unauthenticated requests are redirected to the Authelia portal, authenticated ones reach the app
with `Remote-User` / `Remote-Groups` set by Authelia (a client-sent `Remote-User` is overwritten on this host
only: see rule 11, the wiki must not be reachable any other way).

```yaml
services:
  authelia:                    # the auth portal itself: its own proxy host, no snippet on it
    image: authelia/authelia:4.38
    container_name: authelia
    restart: unless-stopped
    volumes:
      - ./authelia:/config
    networks: [proxy]          # the snippet reaches it as http://authelia:9091
    labels:
      npm.domain: "auth.example.com"
      npm.port: "9091"

  wiki:
    image: requarks/wiki:2
    container_name: wiki
    restart: unless-stopped
    networks: [proxy, wiki-db]
    labels:
      npm.domain: "wiki.example.com"
      npm.port: "3000"
      npm.websocket: "true"
      npm.snippets: "authelia"   # must exist in NPM; an admin picks the container, NPM fills it in

  wiki-db:
    image: postgres:16
    networks: [wiki-db]          # not on the proxy network: not discoverable at all

networks:
  proxy:
    external: true
  wiki-db: {}
```

The admin opens *Add Proxy Host*, picks `wiki` in *Forward Hostname / IP*: domain, port, websockets and the
snippet `authelia` are filled in, then saves (and requests a certificate). If the form says the snippet is
"ignored", it doesn't exist in NPM yet (or the name is misspelled). If a non-admin picks the container, the
form says an admin has to add the snippets.

## The NPM side (only once per server)

Docker discovery needs read access to the Docker API through a socket proxy. Don't mount
`/var/run/docker.sock` into NPM: even read-only, it gives root on the host.

```yaml
services:
  npm:
    image: ghcr.io/pixelplanet/nginx-proxy-manager:ux-resilient-locations
    container_name: npm
    restart: unless-stopped
    ports: ["80:80", "443:443", "81:81"]
    environment:
      NPM_DOCKER_DISCOVERY: "true"
      DOCKER_HOST: "tcp://socket-proxy:2375"
      # NPM_LABEL_ADVANCED_CONFIG: "true"   # only if npm.advanced_config labels should be offered to admins
    volumes:
      - ./data:/data
      - ./letsencrypt:/etc/letsencrypt
    networks: [proxy, socket-proxy]

  socket-proxy:
    image: lscr.io/linuxserver/socket-proxy:latest   # or tecnativa/docker-socket-proxy
    container_name: socket-proxy
    restart: unless-stopped
    read_only: true
    tmpfs: [/run]
    environment:
      CONTAINERS: "1"   # list containers
      NETWORKS: "1"     # list networks
      # everything else, including POST, stays at 0 (denied)
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
    networks: [socket-proxy]
    labels:
      npm.hide: "true"

networks:
  proxy:
    external: true
  socket-proxy:
    internal: true      # only containers attached to it can reach the proxy
```

## Checking your work

- In NPM, open *Add Proxy Host* and click into *Forward Hostname / IP*. The container should appear
  under the Docker group with its port and the state "Online".
- Picking it on a new host should fill domain, scheme, port and the switches from the labels.
- If it is missing: check that it is running, that it is on a network NPM is on, that it doesn't carry
  `npm.hide`, and that the container was recreated after the labels changed.
- If the port is empty: the image exposes several ports and `npm.port` is missing.
- If the domain is not filled: another host already uses it (the option shows "domain in use"), or the
  name was invalid (shown as "ignored"). A container with `npm.path` never fills the domain: it belongs
  to the host of that domain as a custom location.
- If a snippet isn't filled in: the picker wasn't an admin, the host isn't new (or its snippets weren't empty),
  or the name doesn't exist in NPM (shown as "ignored").
- If a host with snippets answers 503 for every request (status *Error*, "Not served (503)"): one of its
  snippets doesn't exist any more (or its location part can't cover the host, because the host's advanced
  config defines locations of its own, or its server part still has a location without `^~` or `=` from
  before NPM refused that: the admin changes it to `^~`). Ask the admin to create it again
  or take it off the host; NPM never serves the app without it. Only one path answers 503: the snippet
  of that custom location is missing.
- If `npm.advanced_config` isn't filled in: the server doesn't set `NPM_LABEL_ADVANCED_CONFIG=true`, the
  advanced config wasn't empty, or the text was refused (the reason, e.g. the first directive that isn't on
  the allowlist, is shown under the container). Keep the label to response headers, timeouts, body size and the like.
- If a path container isn't offered on the *Custom Locations* tab: its `npm.domain` doesn't match one of
  the host's domain names exactly, the host already has a location with that path, or `npm.path` was
  invalid (shown under the container in the picker).
