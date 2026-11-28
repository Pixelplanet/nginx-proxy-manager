## Docker discovery

Without any setup, the forward host field already suggests containers that share a Docker
network with Nginx Proxy Manager, and hosts you used before.

With **Docker discovery** switched on, NPM also reads the Docker API. The forward host field
then lists your containers with their ports and state. Picking a container with `npm.*`
labels fills in the free fields of a new proxy host: domain names, port, scheme and the
switches. Nothing you entered yourself is overwritten, and nothing is saved until you save.

### 1. Create a socket proxy container

Don't mount the Docker socket into NPM: access to it is root access to your server, and
`:ro` does not change that. Run a small proxy that only allows reading containers and
networks instead. With Compose or in your container manager's web UI:

1. Create a container from the image `tecnativa/docker-socket-proxy`, named for example
   `socket-proxy`.
2. Mount `/var/run/docker.sock` to `/var/run/docker.sock`, read-only.
3. Set the variables `CONTAINERS=1` and `NETWORKS=1`. Leave everything else at its default
   (denied).
4. Publish no ports. NPM reaches the proxy over a Docker network.
5. Put it on a network the NPM container is on (or create one and attach both).
6. Optional: give it the label `npm.hide=true`, so it isn't suggested as a forward host.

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

Here NPM has to be attached to the `socket-proxy` network as well.

### 2. Set two variables on the NPM container

```
NPM_DOCKER_DISCOVERY=true
DOCKER_HOST=tcp://socket-proxy:2375
```

Use the name of your proxy container in `DOCKER_HOST`. Then restart (or recreate) the NPM
container.

### 3. Optional: labels on your containers

```yaml
labels:
  npm.domain: "app.example.com, www.app.example.com"
  npm.port: "8080"
  npm.scheme: "http"
  npm.websocket: "true"
```

- `npm.domain`: domain names, separated by commas or spaces
- `npm.port`: forward port
- `npm.scheme`: `http` or `https`
- `npm.websocket`: "Websockets Support"
- `npm.block_exploits`: "Block Common Exploits"
- `npm.caching`: "Cache Assets"
- `npm.http2`: "HTTP/2 Support", turned on once you pick a certificate
- `npm.hide`: never suggest this container (also not in the network scan, as long as Docker
  discovery works)
- `npm.path`: the custom location the container expects to be served under, for example
  `/api/` of its frontend's domain (with `npm.domain` set to that domain)
- `npm.forward_path`: the path sent to the container: `/` strips the location path, left out
  the request path is passed on unchanged
- `npm.snippets`: names of snippets for the host (or, with `npm.path`, for its
  custom location), separated by commas or spaces. Admins only: the snippets must exist in NPM
- `npm.advanced_config`: nginx config for the host's (or location's) advanced configuration.
  Only used when the server sets `NPM_LABEL_ADVANCED_CONFIG=true` (off by default), only for
  admins, at most 16 KiB, and only plain statements of a short list of directives: response headers
  (`add_header`, `more_set_headers`, `proxy_hide_header`, ...), timeouts, `client_max_body_size`, buffering,
  `proxy_redirect`, cookies, `sub_filter`, `gzip` and `expires`. No blocks (`location`, `if`), no files or
  paths, no `proxy_pass` or `auth_request`, and no request headers to the app (`proxy_set_header`,
  `more_set_input_headers`): an SSO snippet sets those (`Remote-User`). SSO and anything else go in a snippet

Switches take `true` or `false`. Docker reads labels when a container is created, so
recreate the container after changing them, then refresh the suggestions.

The domain names are only filled in when the field is still empty. If another host already
uses one of them, the container is marked in the list and the domains are left out.

A container with `npm.path` is a custom location of the host for its `npm.domain`, not a host
of its own: its domains are never filled in and never count as "in use". Picked in a custom
location it fills in the path (when empty) and the forward path. On a host with one of its
domains, the Custom Locations tab offers it as a ready-made location to add with one click.

Snippets and advanced configuration from labels are only filled in for admins, on a new
host (or into the custom location of an `npm.path` container), and only when the field is
still empty. Names that no snippet has are listed as not used; an admin creates snippets on
the Snippets page (Hosts menu). Advanced configuration from a label is shown with a warning:
review it before you save, nothing is saved without you.

```yaml
labels:              # single sign-on through the "authelia" snippet
  npm.domain: "app.example.com"
  npm.snippets: "authelia"
```

```yaml
labels:              # the API of app.example.com, served under /api/ without the prefix
  npm.domain: "app.example.com"
  npm.path: "/api/"
  npm.forward_path: "/"
  npm.port: "3000"
```

### Troubleshooting

If discovery doesn't work, the suggestion list shows the reason. "The connection to the Docker
API was refused" means nothing answers at the address in `DOCKER_HOST` (is the proxy running, on
port 2375?); "The host name in DOCKER_HOST could not be resolved" means NPM and the proxy don't
share a network, or the name in `DOCKER_HOST` is wrong. "The Docker API denied the request"
means the proxy needs `CONTAINERS=1` and `NETWORKS=1`. If you mount the
socket itself and set `PUID`/`PGID`, NPM usually can't open it; the proxy avoids that.

More details: [Upstream Discovery](https://nginxproxymanager.com/advanced-config/upstream-discovery)
