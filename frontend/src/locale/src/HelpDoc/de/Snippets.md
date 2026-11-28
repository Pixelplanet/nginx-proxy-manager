## Was ist ein Snippet?

Ein Snippet ist ein benanntes Stück nginx-Konfiguration, das Proxy Hosts über seinen Namen
verwenden, zum Beispiel Single Sign-on über einen Auth-Proxy wie Authelia oder Authentik. Nur
Admins legen Snippets an und setzen sie bei Hosts. Ein Container kann mit dem Label
`npm.snippets` nach Snippets fragen.

Ein Snippet hat zwei Teile, beide optional:

- **Server-Teil**: wird auf Server-Ebene jedes Hosts eingebunden, der das Snippet verwendet,
  zum Beispiel die interne Location, an die der `auth_request` geht.
- **Location-Teil**: wird in jede Location eingebunden, die es verwendet: die Haupt-Location
  (`/`) des Hosts für die Snippets des Hosts, eine Custom Location für die dort gewählten
  Snippets. Zum Beispiel `auth_request`, die Weiterleitung zur Anmeldeseite und die
  weiterzugebenden Header.

```
# Server-Teil
location /internal/authelia/authz {
  internal;
  proxy_pass http://authelia:9091/api/authz/auth-request;
  proxy_set_header X-Original-Method $request_method;
  proxy_set_header X-Original-URL $scheme://$http_host$request_uri;
  proxy_set_header Content-Length "";
  proxy_pass_request_body off;
}

# Location-Teil
auth_request /internal/authelia/authz;
auth_request_set $user $upstream_http_remote_user;
auth_request_set $redirection_url $upstream_http_location;
proxy_set_header Remote-User $user;
error_page 401 =302 $redirection_url;
```

**Test** prüft das Snippet mit nginx, ohne es zu speichern. **Speichern** prüft es in einem
Test-Host und in jedem Host, der es verwendet: lehnt nginx es ab, wird nichts geändert. Ein
Snippet, das Hosts verwenden, kann nicht gelöscht oder umbenannt werden.

Ohne seine Snippets wird nichts ausgeliefert. Fehlt ein Snippet, das ein Host verwendet (zum
Beispiel nachdem die Datenbank bearbeitet oder wiederhergestellt wurde), bekommt jede Anfrage an
diesen Host 503, bis das Snippet wieder angelegt oder vom Host genommen wird; eine eigene
Location, die es verwendet, antwortet allein mit 503. Der Status des Hosts zeigt das als Fehler.
Definiert die erweiterte Konfiguration des Hosts eine eigene `location /`, würde der Location-Teil
der Snippets des Hosts nirgends wirken: so ein Speichern wird abgelehnt, nutze stattdessen eine
eigene Location unter `/`.
