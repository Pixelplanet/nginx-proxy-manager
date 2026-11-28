---
outline: deep
---

# Nginx Snippets

A snippet is a named piece of nginx configuration that administrators write once and put on as many
proxy hosts (or single custom locations) as they like. The typical use is single sign-on through an
auth proxy such as [Authelia](https://www.authelia.com/) or [Authentik](https://goauthentik.io/): every
protected app needs the same `auth_request` lines, and changing them in one place updates every host.

Snippets are managed under **Hosts > Snippets**. Only administrators can see that page, create or change
snippets, or put them on hosts. Other users can still edit a host that uses snippets: its snippets stay as
they are (see [Users who aren't administrators](#users-who-aren-t-administrators)).

## The two parts of a snippet

SSO setups need configuration in two places, so a snippet has two parts. Either can be empty.

| Part | Where it goes | Typical content |
|---|---|---|
| Server part | Once at server level of every host that uses the snippet (on the host or on one of its custom locations) | The internal location the `auth_request` subrequest goes to |
| Location part | Inside each location that uses the snippet | `auth_request`, `auth_request_set`, `proxy_set_header Remote-User ...`, `error_page 401 =302 ...` |

Where the location part goes:

- **Snippets of a host** (Details tab of the host) apply to the **whole host**: the generated `location /`,
  every custom location (also regex locations like `~ ^/api` and named ones like `@fallback`) and, with
  **Cache Assets** on, the asset locations (`*.css`, `*.js`, images, fonts) of the host and of each custom
  location, so nothing on the host can be fetched past the login. A custom location that also has the snippet
  itself gets it once.
- **Snippets of a custom location** (on its card in the Custom Locations tab): that location only, including
  its cached asset copy. Use them to protect only part of a host, for example `/admin`.

The locations of a server part (the one the `auth_request` goes to) must be written with `^~` or `=`, as in
the examples below: `location ^~ /internal/authelia/authz { internal; ... }`. Named locations (`@name`) are
fine too. nginx prefers a regex location over a plain prefix location, so with `location /internal/authelia/authz`
a regex custom location of the host such as `~ ^/` would be chosen for the auth subrequest as well, answer it
with 200 from the app and let every request through. A regex location in a server part has the same problem
with the host's regex locations. So a server part with a plain prefix or regex location at server level (also
in a file it includes) is refused when it is saved or tested. Locations nested inside a `^~` location are fine.

To leave part of a host unprotected (for example an API that uses tokens), put the snippet on the custom
locations to protect instead of on the host, or serve that part from a host of its own.

Locations written into the host's own advanced configuration (`location /x { ... }`, also in a file it
includes) can't get the host's snippets: requests to them would bypass the snippets. So a host whose advanced
configuration defines any location can't have snippets with a location part: such a save is refused, and so is
a change to a snippet that would add a location part to such a host. Move those locations to custom locations
(they get the host's snippets), or take the snippet off the host.

The same goes for a custom location with snippets of its own (say `/admin`): a location in the host's advanced
configuration or in the server part of another snippet the host uses (`location ~ ^/admin/x`,
`location ^~ /admin/api`, `= /admin`, also in included files) that nginx would pick for some of its requests
serves them without its snippets. Such a save, or a snippet change that adds one, is refused (see
[below](#what-npm-checks-every-time-it-renders-a-host)). A location of a snippet's server part doesn't count
against that snippet's own location part: Authentik's `location ^~ /outpost.goauthentik.io` next to its
`auth_request` on `/` is fine.

## Users who aren't administrators

Users who may edit a host but aren't administrators can't put snippets on it or take them off. Their changes
also can't take requests away from a snippet:

- The host's snippets cover every location, also ones they add.
- A custom location with its own snippets can't be deleted, renamed or switched off, and its snippets can't
  be moved to another location. Locations are compared as nginx tells them apart: `/admin` and `^~ /admin`
  are the same location (changing the modifier is fine), `/admin` and `/admin/` are two different ones, so
  that change is a rename. Its other settings (forward host, port, ...) can be changed.
- No location may be added that would get requests meant for a location with its own snippets: no regex
  location, and no location within its path (`/admin/x`, `/adminx` or `= /admin` next to `/admin`). When the
  protected location is a regex location, no location can be added at all (except named ones), the regex
  locations can't be reordered and no modifier can change.
- No location may be added that would get the requests for a location of the snippets' server parts (the auth
  subrequest): on a host that uses such a snippet, no regex location, and no location within the path of one
  (`= /internal/authelia/authz`, `/outpost.goauthentik.io/auth`). Named locations are always fine.
- The access list of a host with snippets, and of a custom location that gets snippets, can't be changed
  either (see [Access lists](#access-lists)).

A location that was already there (added by an administrator) stays as it is.

## What NPM checks every time it renders a host

The checks above stop a save; what nginx is finally given is checked again every time a host that uses
snippets is rendered (saved, regenerated, at startup), whoever saved it and whenever: a location saved
before a snippet was added to the host, a row changed in the database, a config written by an older version.
Paths are read as nginx reads them, so a quoted path keeps its modifier: `location "~^/admin"` is a regex
location, `"=/x"` an exact one and `"^~/x"` a `^~` one.

- **A location that would catch the requests to a location of a snippet's server part** (the auth
  subrequest), for example `= /internal/authelia/authz` or `/internal/authelia/authz/x`: it is **left out**
  (not even a 503 placeholder, which would catch them too). Its requests go to the snippet's internal
  location.
- **A location that would take requests away from a custom location with snippets of its own**, without
  having all of them: a regex location, a longer prefix or `^~` location, or an exact location within its
  path (`/admin/x`, `^~ /admin/`, `= /admin` next to `/admin`); for a protected regex location also exact
  and `^~` locations it may match, earlier regex locations and prefix locations with a cached asset location.
  It answers **503** (quarantined). Give it the same snippets, change its path, or put the snippet on the
  host.
- **A regex custom location with snippets of its own on a host with Cache Assets**: the host's asset
  location comes first in nginx's order and would serve its `*.css`, `*.js`, ... without the snippets. The
  whole host answers **503**. Turn off Cache Assets, use a prefix location, or put the snippet on the host.
- **A location in the host's advanced configuration or in a snippet's server part** (also in the files they
  include) that would take requests away from a custom location with snippets of its own, by the same rules
  (it comes before every custom location in nginx's order), or catch the requests to a snippet's server part
  location (`location = /internal/authelia/authz` in the advanced configuration): that text is written by an
  administrator and can't be replaced by a placeholder, so the whole host answers **503**.
- **A custom location within `/.well-known/acme-challenge/`** (`/.well-known/acme-challenge/x`, `= ...`,
  `^~ ...`): nginx would pick it instead of NPM's own challenge location, which is served without any login
  (see [below](#a-snippet-that-is-gone-nothing-is-served-without-it)). On a host that uses snippets it answers
  **503**.

The host's status names each of these. A save that would cause one of them is refused (also for
administrators), so they only show up for configurations saved before or outside NPM. At startup, the hosts
that use snippets are regenerated when their config was written by an older version or one of these checks
fails, also with `NPM_RECONCILE_ON_START=false`.

## Access lists

With snippets an access list can only restrict further. In every location that gets a snippet's location part,
the access list is rendered with `satisfy all`, also when the list says **Satisfy Any**: an `auth_request` and
the list's allow rules both run in nginx's access phase, and with `satisfy any` a client the list allows
(`allow all`, an IP range) would get in without logging in. So a request must pass the list and the snippet.
Users who aren't administrators can't change the access list of a host with snippets or of a custom location
that gets snippets.

## A snippet that is gone: nothing is served without it

A snippet usually protects an app, so NPM never serves a host or location without the snippets it names
(fail closed). A snippet in use can't be deleted or renamed, but its row can still disappear, for example
when the database is edited by hand or a backup is restored without it. The next time the host is rendered
(saved, regenerated, or at startup):

- **A snippet of the host itself is missing**: every request to the host gets **503**. The host is rendered
  as a bare server: its listen lines and certificate and `location / { return 503; }`, nothing else (no
  custom locations, no advanced configuration, no snippet parts, no asset cache, no HSTS or forced HTTPS, no
  `/data/nginx/custom/server_proxy.conf`). With a Let's Encrypt certificate, `/.well-known/acme-challenge/`
  still works so the certificate can be renewed: nginx answers those requests from NPM's own challenge
  location (`location ^~ /.well-known/acme-challenge/`, files from `/data/letsencrypt-acme-challenge`), not
  from the app. A custom location inside that path is refused on hosts with snippets anyway (see
  [above](#what-npm-checks-every-time-it-renders-a-host)). The host's status is **Error** ("Not served (503)").
- **A snippet of a custom location is missing**: that location answers **503** (it is quarantined like a
  location nginx rejects, so requests don't fall through to another location), the rest of the host is
  served. The location's status says which snippet is missing.
- The same applies to a host whose snippets' location parts can't cover it (its advanced configuration
  defines locations, see above), for example after an upgrade: the whole host answers 503.
- **A snippet whose server part has a plain prefix or regex location** (saved before such snippets were
  refused, or a file it includes changed since): it is not used at all, and every host that uses it, on the
  host or on an enabled custom location, answers **503** like a host with a missing snippet. NPM checks this
  at startup (the hosts that use such a snippet are regenerated, and the log names the snippet) and whenever
  a host is rendered; the host's status names the snippet. Change the location to `^~` or `=` and save the
  snippet: the hosts are served again.

To fix it, create the snippet again with the same name, or (as an administrator) take the name off the host
or location and save. Regenerating all configs (**Settings > Nginx**) lists such hosts under warnings.

A custom location that uses snippets is never left out of the config: when nginx rejects even its 503
placeholder, the host is not served (it is taken offline, a save is refused) rather than letting the
location's requests reach another location without the snippet.

The parts are written to `/data/nginx/snippets/<name>.server.conf` and `/data/nginx/snippets/<name>.location.conf`
and the host configs include them. The database is the source of truth: the files are rewritten from it
when NPM starts and when all host configs are regenerated, so don't edit them by hand.

## Saving and testing

A snippet is checked before it is saved:

- the name: lower case letters, digits, `_` and `-`, starting with a letter or digit, at most 64 characters
- each part at most 64 KiB (65536 bytes of UTF-8)
- the same rules as advanced configuration for `include`, `access_log` and `error_log` (no writing into or
  including other hosts' generated configs), and braces `{ }` must be balanced in each part
- the locations of the server part (and of the files it includes) must use `^~` or `=`, or be named, see
  [above](#the-two-parts-of-a-snippet)
- then `nginx -t`: the new files are written, every enabled host that uses the snippet is regenerated, and a
  test host uses it on its main location and on a custom location (so a new snippet is checked where it will
  go, too). When nginx rejects it, all files are put back and nothing is saved; the error says which part
  and which line.

**Test** in the snippet dialog runs the same checks without saving anything.

A snippet that hosts use can't be deleted or renamed: the dialog lists the hosts. Take the snippet off
them first. Changes are recorded in the audit log.

Snippets are trusted configuration, like advanced configuration: whatever an administrator writes into one
runs in nginx for every host that uses it.

## What snippets protect, and what not

A snippet protects the paths of the hosts (and locations) it is on, not the app behind them. Every other way to
the same upstream is open as it is:

- another proxy host (or a custom location of another host) that forwards to the same app, also one a user who
  isn't an administrator creates: it has no snippet unless one is put on it
- the app's own port, for anyone who can reach it on the network (other containers, the host, the LAN)

A client also sends any header it likes. The location part of a snippet sets `Remote-User` (and the other
headers of the auth proxy) on every request it forwards, so on a protected host a client can't fake them, but a
host without the snippet forwards a client's `Remote-User: admin` to the app unchanged. So an app that logs
users in by such a header must only trust it on the way through the protected host:

- let only NPM reach the app (a Docker network only NPM and the app are on, no published port), and
- don't let other hosts forward to it, or clear the header there: a snippet with the location part
  `proxy_set_header Remote-User "";` (one line per header) on those hosts, or the same line in their advanced
  configuration
- if the app can, have it check where the header comes from (a trusted proxy setting, a shared secret header)

## Example: Authelia

Authelia (4.38 and later) answers nginx's `auth_request` at `/api/authz/auth-request`. With Authelia
reachable from NPM as `authelia:9091` and its portal at `https://auth.example.com`, create a snippet named
`authelia`:

**Server part**

```nginx
location ^~ /internal/authelia/authz {
    internal;
    proxy_pass http://authelia:9091/api/authz/auth-request;
    proxy_pass_request_body off;
    proxy_set_header Content-Length "";
    proxy_set_header X-Original-Method $request_method;
    proxy_set_header X-Original-URL $scheme://$http_host$request_uri;
    proxy_set_header X-Forwarded-For $remote_addr;
}
```

**Location part**

```nginx
auth_request /internal/authelia/authz;

# who logged in, for the app
auth_request_set $user $upstream_http_remote_user;
auth_request_set $groups $upstream_http_remote_groups;
auth_request_set $name $upstream_http_remote_name;
auth_request_set $email $upstream_http_remote_email;
# always set: a client can't send its own Remote-User past the proxy
proxy_set_header Remote-User $user;
proxy_set_header Remote-Groups $groups;
proxy_set_header Remote-Name $name;
proxy_set_header Remote-Email $email;

# not logged in: to the portal, and back afterwards
auth_request_set $redirection_url $upstream_http_location;
error_page 401 =302 $redirection_url;
```

Authelia sends the portal URL (with the address to come back to) in the `Location` header of its 401 answer
when its session cookie domain and `authelia_url` are configured; with older versions write the URL yourself:
`error_page 401 =302 https://auth.example.com/?rd=$scheme://$http_host$request_uri;`.

Then pick `authelia` under **Snippets** on the hosts to protect, or on a custom location (for example
`/admin`) to protect only that part.

## Example: Authentik

For Authentik's embedded outpost reachable as `authentik-server:9000`:

**Server part**

```nginx
location ^~ /outpost.goauthentik.io {
    proxy_pass http://authentik-server:9000/outpost.goauthentik.io;
    proxy_set_header Host $host;
    proxy_set_header X-Original-URL $scheme://$http_host$request_uri;
    add_header Set-Cookie $auth_cookie;
    auth_request_set $auth_cookie $upstream_http_set_cookie;
    proxy_pass_request_body off;
    proxy_set_header Content-Length "";
}

location @goauthentik_proxy_signin {
    internal;
    add_header Set-Cookie $auth_cookie;
    return 302 /outpost.goauthentik.io/start?rd=$scheme://$http_host$request_uri;
}
```

**Location part**

```nginx
auth_request /outpost.goauthentik.io/auth/nginx;
error_page 401 = @goauthentik_proxy_signin;
auth_request_set $auth_cookie $upstream_http_set_cookie;
add_header Set-Cookie $auth_cookie;

auth_request_set $authentik_username $upstream_http_x_authentik_username;
auth_request_set $authentik_groups $upstream_http_x_authentik_groups;
auth_request_set $authentik_email $upstream_http_x_authentik_email;
proxy_set_header X-authentik-username $authentik_username;
proxy_set_header X-authentik-groups $authentik_groups;
proxy_set_header X-authentik-email $authentik_email;
```

## From container labels

A container can ask for snippets with the `npm.snippets` label (comma or space separated names), see
[Upstream Discovery](/advanced-config/upstream-discovery#labels). The snippets must exist in NPM: an
administrator creates them, the label only names them. When an administrator picks the container in a new
proxy host, its snippets are filled in (on the custom location, for a container with `npm.path`); names that
don't exist are shown as ignored. For other users the label is ignored, with a hint that an administrator has
to add the snippets.

```yaml
services:
  wiki:
    image: example/wiki
    networks: [npm_default]
    labels:
      npm.domain: "wiki.example.com"
      npm.port: "3000"
      npm.snippets: "authelia"
```

## API

`GET`, `POST /api/nginx/snippets`, `GET`, `PUT`, `DELETE /api/nginx/snippets/{id}` and
`POST /api/nginx/snippets/test` (admin only). Proxy hosts have a `snippets` list of names, and so does each
entry of their `locations`. A host's `meta.nginx_snippets` shows the snippets as last rendered: `applied`,
`missing` (names with no snippet, on the host or a location), `unplaced` (location parts of the host's
snippets that can't cover the host because its advanced configuration defines locations), `refused` (snippets
whose server part has a plain prefix or regex location), `blocked` (the host's own missing and unplaced names,
every refused one and those of an `asset_cache`, `advanced_config` or `server_part` conflict: while it isn't
empty the host answers 503) and `shadowed` (`{path, by, reason}` for each location that would serve requests
without the snippets that protect them, see [above](#what-npm-checks-every-time-it-renders-a-host); `reason`
is `server_location`, `location`, `asset_cache`, `unprotected`, `advanced_config` (a location of the host's
advanced configuration), `server_part` (a location of a snippet's server part) or `acme_challenge` (a custom
location within `/.well-known/acme-challenge/`, `by` is `^~ /.well-known/acme-challenge/`)). A custom location with a missing snippet has status
`quarantined` and code `missing_snippet` in `meta.nginx_locations`, with the names in `params.names`; one that
would take requests away from a protected location has code `snippet_conflict` with that location (or the
snippet's location line) in `params.path`. A host save that would cause a conflict fails with 400
(`message_i18n` `snippets.conflict-refused`), a snippet save with `snippets.conflict-hosts`. A snippet save that would add a location part to such a host fails with 400 and
`error.details.kind` `snippet_unplaced` (the hosts), a part that can't be saved with `snippet_part` (`part`,
`code`, `detail`): a server part location without `^~` or `=` has `code` `location_modifier` and the location
line as `detail`, for example `location /internal/authelia/authz`.
