## What is a Snippet?

A snippet is a named piece of nginx configuration that proxy hosts use by name, for example
single sign-on through an auth proxy such as Authelia or Authentik. Only admins create
snippets and put them on hosts. A container can ask for snippets with the `npm.snippets` label.

A snippet has two parts, both optional:

- **Server part**: included at server level of every host that uses the snippet, for example
  the internal location the `auth_request` goes to. Its locations must be written with `^~` or
  `=` (or be named, `@name`): nginx prefers a regex location of the host over a plain prefix
  location, so it would catch the `auth_request` and let every request through. A save with a
  plain prefix or regex location is refused.
- **Location part**: included in each location that uses it. The host's snippets apply to the
  whole host: the main location, every custom location (regex ones too) and the cached-asset
  locations. A custom location's snippets apply to that location only. For example
  `auth_request`, the redirect to the login page and the headers to pass on.

```
# Server part
location ^~ /internal/authelia/authz {
  internal;
  proxy_pass http://authelia:9091/api/authz/auth-request;
  proxy_set_header X-Original-Method $request_method;
  proxy_set_header X-Original-URL $scheme://$http_host$request_uri;
  proxy_set_header Content-Length "";
  proxy_pass_request_body off;
}

# Location part
auth_request /internal/authelia/authz;
auth_request_set $user $upstream_http_remote_user;
auth_request_set $redirection_url $upstream_http_location;
proxy_set_header Remote-User $user;
error_page 401 =302 $redirection_url;
```

**Test** checks the snippet with nginx without saving it. **Save** checks it in a test host
and in every host that uses it: when nginx rejects it, nothing is changed. A snippet that
hosts use can't be deleted or renamed.

Nothing is served without its snippets. If a snippet a host uses is gone (for example after
the database was edited or restored), every request to that host gets a 503 until the snippet
is created again or taken off the host; a custom location that uses it answers 503 on its own.
The host's status shows it as an error. Locations in the host's own advanced configuration
can't get the host's snippets (they would bypass them): such a save is refused, use custom
locations instead.

Users who aren't admins can't change snippets. They also can't delete, rename (`/x` and `^~ /x`
are the same location, `/x/` is another one) or switch off a custom location with snippets, or
add a location that takes requests away from it (a regex location, or one within its path),
or from a location of a snippet's server part. Nor can they change the access list of a host or
location with snippets.

NPM checks this again every time it writes a host's config, reading paths as nginx does
(`"~^/admin"` is a regex location): a location that would catch a snippet's internal location
is left out, one that would take requests away from a location with snippets it doesn't have
answers 503, and the host's status says why. Such a save is refused, also for admins.

With snippets an access list can only restrict further: where a snippet applies, the list is
used with "satisfy all", even when it is set to Satisfy Any.

A snippet saved before plain prefix and regex locations were refused in server parts is not
used: every host that uses it (on the host or on a custom location) gets a 503 for every
request, and its status names the snippet, until the location is changed to `^~` or `=`.
