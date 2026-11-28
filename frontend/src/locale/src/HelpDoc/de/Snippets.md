## Was ist ein Snippet?

Ein Snippet ist ein benanntes Stück nginx-Konfiguration, das Proxy Hosts über seinen Namen
verwenden, zum Beispiel Single Sign-on über einen Auth-Proxy wie Authelia oder Authentik. Nur
Admins legen Snippets an und setzen sie bei Hosts. Ein Container kann mit dem Label
`npm.snippets` nach Snippets fragen.

Ein Snippet hat zwei Teile, beide optional:

- **Server-Teil**: wird auf Server-Ebene jedes Hosts eingebunden, der das Snippet verwendet,
  zum Beispiel die interne Location, an die der `auth_request` geht. Seine Locations müssen mit
  `^~` oder `=` geschrieben werden (oder benannt sein, `@name`): nginx zieht eine Regex-Location
  des Hosts einer einfachen Präfix-Location vor, sie würde also den `auth_request` abfangen und
  jede Anfrage durchlassen. Ein Speichern mit einer einfachen Präfix- oder Regex-Location wird
  abgelehnt.
- **Location-Teil**: wird in jede Location eingebunden, die es verwendet. Die Snippets des
  Hosts gelten für den ganzen Host: die Haupt-Location, jede Custom Location (auch Regex-
  Locations) und die Locations für gecachte Assets. Die Snippets einer Custom Location gelten
  nur für diese. Zum Beispiel `auth_request`, die Weiterleitung zur Anmeldeseite und die
  weiterzugebenden Header.

```
# Server-Teil
location ^~ /internal/authelia/authz {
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
Locations in der erweiterten Konfiguration des Hosts bekommen die Snippets des Hosts nicht (sie
würden sie umgehen): so ein Speichern wird abgelehnt, nutze stattdessen Custom Locations.

Benutzer, die keine Admins sind, können Snippets nicht ändern. Sie können auch eine Custom
Location mit Snippets nicht löschen, umbenennen (`/x` und `^~ /x` sind dieselbe Location, `/x/`
ist eine andere) oder ausschalten, und keine Location hinzufügen, die ihr Anfragen wegnimmt
(eine Regex-Location oder eine innerhalb ihres Pfads) oder einer Location aus dem Server-Teil
eines Snippets. Auch die Zugriffsliste eines Hosts oder einer Location mit Snippets können sie
nicht ändern.

NPM prüft das jedes Mal erneut, wenn es die Konfiguration eines Hosts schreibt, und liest Pfade
so wie nginx (`"~^/admin"` ist eine Regex-Location): eine Location, die die interne Location
eines Snippets abfangen würde, wird weggelassen, eine, die einer Location mit Snippets, die ihr
fehlen, Anfragen wegnehmen würde, antwortet mit 503, und der Status des Hosts sagt warum. So ein
Speichern wird abgelehnt, auch für Admins.

Mit Snippets kann eine Zugriffsliste nur weiter einschränken: wo ein Snippet gilt, wird die
Liste mit „satisfy all“ verwendet, auch wenn sie auf „Satisfy Any“ steht.

Ein Snippet, das gespeichert wurde, bevor einfache Präfix- und Regex-Locations im Server-Teil
abgelehnt wurden, wird nicht verwendet: jeder Host, der es verwendet (am Host oder an einer
Custom Location), bekommt für jede Anfrage 503, und sein Status nennt das Snippet, bis die
Location auf `^~` oder `=` geändert ist.
