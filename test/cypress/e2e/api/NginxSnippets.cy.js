/// <reference types="cypress" />

// Named nginx snippets (/api/nginx/snippets): admin-only CRUD, the nginx check that refuses a snippet nginx
// rejects, the 409 for a snippet in use, the admin-only rule for snippets on hosts, and what a host using one
// serves. The SSO flow at the end needs the e2e fixture (network aliases sso-auth: an Authelia-like auth endpoint
// on 9091 that accepts the cookie authelia_session=good, sso-app: an app on 8088 that echoes the request headers);
// without it that part is skipped.
describe('Nginx snippets', () => {
	const nonAdmin = {
		email:  'snippets-user@example.com',
		secret: 'changeme',
	};

	let token;
	let userToken;

	const proxyHost = (domain, extra) => Object.assign({
		domain_names:            [domain],
		forward_scheme:          'http',
		forward_host:            'examplesite',
		forward_port:            80,
		access_list_id:          0,
		certificate_id:          0,
		meta:                    {},
		advanced_config:         '',
		locations:               [],
		block_exploits:          false,
		caching_enabled:         false,
		allow_websocket_upgrade: false,
		http2_support:           false,
		hsts_enabled:            false,
		hsts_subdomains:         false,
		ssl_forced:              false,
	}, extra || {});

	const location = (path, extra) => Object.assign({
		path:            path,
		forward_scheme:  'http',
		forward_host:    'examplesite',
		forward_port:    80,
		advanced_config: '',
	}, extra || {});

	// status code, Location and the body of a request to the fullstack container with that Host header
	const fetch = (host, path = '/', headers = []) => {
		const extra = headers.map((h) => `-H '${h}'`).join(' ');
		const out = `/tmp/snippet-${Date.now()}-${Math.random().toString(36).slice(2)}`;
		return cy.task('exec', {
			command: `curl --noproxy '*' -s -o ${out} -w '%{http_code} %{redirect_url}' -H 'Host: ${host}' ${extra} 'http://fullstack${path}'; echo; cat ${out}; rm -f ${out}`,
		}, { log: false }).then((result) => {
			const [first, ...rest] = result.stdout.split('\n');
			const [status, redirect] = first.trim().split(' ');
			return { status: Number(status), redirect: redirect || '', body: rest.join('\n') };
		});
	};

	const createSnippet = (data, tok = token) => cy.task('backendApiPost', {
		token:         tok,
		path:          '/api/nginx/snippets',
		data:          data,
		returnOnError: true,
	});

	before(() => {
		cy.resetUsers();
		cy.getToken().then((tok) => {
			token = tok;
			cy.task('backendApiPost', {
				token: token,
				path:  '/api/users',
				data:  {
					name:     'Snippets User',
					nickname: 'snippets',
					email:    nonAdmin.email,
					roles:    [],
					auth:     { type: 'password', secret: nonAdmin.secret },
				},
			}).then((user) => {
				cy.task('backendApiPut', {
					token: token,
					path:  `/api/users/${user.id}/permissions`,
					data:  { visibility: 'all', proxy_hosts: 'manage' },
				});
				cy.getToken(null, { identity: nonAdmin.email, secret: nonAdmin.secret }).then((tok2) => {
					userToken = tok2;
				});
			});
		});
	});

	it('Should create, read, update and list a snippet', () => {
		createSnippet({
			name:            'cy-headers',
			description:     'Adds a header',
			server_config:   '',
			location_config: 'add_header X-Cy-Snippet "one" always;',
		}).then((data) => {
			cy.validateSwaggerSchema('post', 201, '/nginx/snippets', data);
			expect(data.name).to.equal('cy-headers');
			expect(data.used_by).to.equal(0);

			cy.task('backendApiGet', { token: token, path: `/api/nginx/snippets/${data.id}` }).then((row) => {
				cy.validateSwaggerSchema('get', 200, '/nginx/snippets/{snippetID}', row);
				expect(row.location_config).to.equal('add_header X-Cy-Snippet "one" always;');
			});
			cy.task('backendApiPut', {
				token: token,
				path:  `/api/nginx/snippets/${data.id}`,
				data:  { description: 'Adds the X-Cy-Snippet header' },
			}).then((row) => {
				cy.validateSwaggerSchema('put', 200, '/nginx/snippets/{snippetID}', row);
				expect(row.description).to.equal('Adds the X-Cy-Snippet header');
			});
			cy.task('backendApiGet', { token: token, path: '/api/nginx/snippets' }).then((rows) => {
				cy.validateSwaggerSchema('get', 200, '/nginx/snippets', rows);
				expect(rows.map((r) => r.name)).to.include('cy-headers');
			});
		});
	});

	it('Should refuse a taken name and an invalid name', () => {
		createSnippet({ name: 'cy-headers' }).then((data) => {
			expect(data.error.code).to.equal(400);
			expect(data.error.message_i18n).to.equal('snippets.name-taken');
		});
		createSnippet({ name: 'Not Valid' }).then((data) => {
			expect(data.error.code).to.equal(400);
		});
	});

	it('Should be admin only', () => {
		cy.task('backendApiGet', { token: userToken, path: '/api/nginx/snippets', returnOnError: true }).then((data) => {
			expect(data.error.code).to.equal(403);
		});
		createSnippet({ name: 'cy-user' }, userToken).then((data) => {
			expect(data.error.code).to.equal(403);
		});
		cy.task('backendApiPost', {
			token:         userToken,
			path:          '/api/nginx/snippets/test',
			data:          { name: 'cy-user', location_config: 'return 200;' },
			returnOnError: true,
		}).then((data) => {
			expect(data.error.code).to.equal(403);
		});
	});

	it('Should refuse a snippet that nginx rejects and keep the previous version', () => {
		createSnippet({ name: 'cy-broken', location_config: 'add_header X-A 1;\nthis_is_not_a_directive on;' }).then((data) => {
			expect(data.error.code).to.equal(400);
			expect(data.error.details.context).to.equal('snippet');
			expect(data.error.details.area).to.equal('snippet_location');
			expect(data.error.details.relative_line).to.equal(2);
			expect(data.error.message).to.match(/this_is_not_a_directive/);
		});
		cy.task('backendApiGet', { token: token, path: '/api/nginx/snippets' }).then((rows) => {
			expect(rows.map((r) => r.name)).not.to.include('cy-broken');
			const row = rows.find((r) => r.name === 'cy-headers');
			cy.task('backendApiPut', {
				token:         token,
				path:          `/api/nginx/snippets/${row.id}`,
				data:          { server_config: 'location /x {' },
				returnOnError: true,
			}).then((data) => {
				// unbalanced braces are refused before nginx is asked
				expect(data.error.code).to.equal(400);
			});
			cy.task('backendApiPut', {
				token:         token,
				path:          `/api/nginx/snippets/${row.id}`,
				data:          { server_config: 'proxy_buffering maybe;' },
				returnOnError: true,
			}).then((data) => {
				expect(data.error.code).to.equal(400);
				expect(data.error.details.area).to.equal('snippet_server');
			});
			cy.task('backendApiGet', { token: token, path: `/api/nginx/snippets/${row.id}` }).then((again) => {
				expect(again.server_config).to.equal('');
			});
		});
	});

	it('Should refuse a server part location that a regex location could catch', () => {
		const plain = 'location /internal/cy-plain {\n  internal;\n  return 204;\n}';
		const expectRefused = (data, detail) => {
			expect(data.error.code).to.equal(400);
			expect(data.error.details).to.deep.equal({
				kind:   'snippet_part',
				part:   'server',
				code:   'location_modifier',
				detail: detail,
			});
		};
		createSnippet({ name: 'cy-plain', server_config: plain }).then((data) => {
			expectRefused(data, 'location /internal/cy-plain');
		});
		createSnippet({ name: 'cy-plain', server_config: 'location ~ ^/internal/ { internal; }' }).then((data) => {
			expectRefused(data, 'location ~ ^/internal/');
		});
		cy.task('backendApiPost', {
			token:         token,
			path:          '/api/nginx/snippets/test',
			data:          { name: 'cy-plain', server_config: plain },
			returnOnError: true,
		}).then((data) => {
			expectRefused(data, 'location /internal/cy-plain');
		});
		cy.task('backendApiGet', { token: token, path: '/api/nginx/snippets' }).then((rows) => {
			expect(rows.map((r) => r.name)).not.to.include('cy-plain');
			const row = rows.find((r) => r.name === 'cy-headers');
			cy.task('backendApiPut', {
				token:         token,
				path:          `/api/nginx/snippets/${row.id}`,
				data:          { server_config: plain },
				returnOnError: true,
			}).then((data) => {
				expectRefused(data, 'location /internal/cy-plain');
			});
		});
		// ^~, = and named locations are fine
		createSnippet({
			name:          'cy-pinned',
			server_config: 'location ^~ /internal/cy-a { internal; return 204; }\nlocation = /internal/cy-b { internal; return 204; }\nlocation @cy_named { return 204; }',
		}).then((data) => {
			cy.validateSwaggerSchema('post', 201, '/nginx/snippets', data);
			cy.task('backendApiDelete', { token: token, path: `/api/nginx/snippets/${data.id}` });
		});
	});

	it('Should test a snippet without saving it', () => {
		cy.task('backendApiPost', {
			token: token,
			path:  '/api/nginx/snippets/test',
			data:  { name: 'cy-trial', location_config: 'add_header X-Trial 1;' },
		}).then((data) => {
			cy.validateSwaggerSchema('post', 200, '/nginx/snippets/test', data);
			expect(data.ok).to.equal(true);
		});
		cy.task('backendApiPost', {
			token: token,
			path:  '/api/nginx/snippets/test',
			data:  { name: 'cy-trial', location_config: 'nope_directive 1;' },
		}).then((data) => {
			cy.validateSwaggerSchema('post', 200, '/nginx/snippets/test', data);
			expect(data.ok).to.equal(false);
			expect(data.nginx_details.area).to.equal('snippet_location');
			expect(data.nginx_err).to.match(/nope_directive/);
		});
		cy.task('backendApiGet', { token: token, path: '/api/nginx/snippets' }).then((rows) => {
			expect(rows.map((r) => r.name)).not.to.include('cy-trial');
		});
	});

	it('Should serve a host with the snippet, refuse deleting it while in use, and update the host on a change', () => {
		cy.task('backendApiPost', {
			token: token,
			path:  '/api/nginx/proxy-hosts',
			data:  proxyHost('cy-snippets.example.com', {
				snippets:  ['cy-headers'],
				locations: [location('/plain'), location('/other', { snippets: ['cy-headers'] })],
			}),
		}).then((host) => {
			cy.validateSwaggerSchema('post', 201, '/nginx/proxy-hosts', host);
			expect(host.snippets).to.deep.equal(['cy-headers']);
			expect(host.meta.nginx_online).to.equal(true);
			expect(host.meta.nginx_snippets.applied).to.deep.equal(['cy-headers']);
			expect(host.meta.nginx_snippets.blocked).to.deep.equal([]);

			cy.waitUntil(() => fetch('cy-snippets.example.com').then((r) => r.status === 200), { timeout: 15000, interval: 500 });
			cy.task('exec', { command: `curl --noproxy '*' -s -D - -o /dev/null -H 'Host: cy-snippets.example.com' http://fullstack/` }).then((r) => {
				expect(r.stdout).to.match(/x-cy-snippet: one/i);
			});
			// the host's snippets apply to every location of the host
			cy.task('exec', { command: `curl --noproxy '*' -s -D - -o /dev/null -H 'Host: cy-snippets.example.com' http://fullstack/plain` }).then((r) => {
				expect(r.stdout).to.match(/x-cy-snippet: one/i);
			});
			cy.task('exec', { command: `curl --noproxy '*' -s -D - -o /dev/null -H 'Host: cy-snippets.example.com' http://fullstack/other` }).then((r) => {
				expect(r.stdout).to.match(/x-cy-snippet: one/i);
			});

			cy.task('backendApiGet', { token: token, path: '/api/nginx/snippets' }).then((rows) => {
				const row = rows.find((r) => r.name === 'cy-headers');
				expect(row.used_by).to.equal(1);
				expect(row.hosts[0].id).to.equal(host.id);
				expect(row.hosts[0].on_host).to.equal(true);
				expect(row.hosts[0].locations).to.deep.equal(['/other']);

				cy.task('backendApiDelete', {
					token:         token,
					path:          `/api/nginx/snippets/${row.id}`,
					returnOnError: true,
				}).then((data) => {
					expect(data.error.code).to.equal(409);
					expect(data.error.details.kind).to.equal('snippet_in_use');
					expect(data.error.details.hosts.map((h) => h.id)).to.deep.equal([host.id]);
				});

				// a change reaches the host without saving the host
				cy.task('backendApiPut', {
					token: token,
					path:  `/api/nginx/snippets/${row.id}`,
					data:  { location_config: 'add_header X-Cy-Snippet "two" always;' },
				});
				cy.waitUntil(() => cy.task('exec', {
					command: `curl --noproxy '*' -s -D - -o /dev/null -H 'Host: cy-snippets.example.com' http://fullstack/`,
				}, { log: false }).then((r) => /x-cy-snippet: two/i.test(r.stdout)), { timeout: 15000, interval: 500 });
			});

			// users who aren't admins can save the host, but not change its snippets
			cy.task('backendApiPut', {
				token: userToken,
				path:  `/api/nginx/proxy-hosts/${host.id}`,
				data:  { forward_port: 80 },
			}).then((data) => {
				expect(data.snippets).to.deep.equal(['cy-headers']);
			});
			cy.task('backendApiPut', {
				token:         userToken,
				path:          `/api/nginx/proxy-hosts/${host.id}`,
				data:          { snippets: [] },
				returnOnError: true,
			}).then((data) => {
				expect(data.error.code).to.equal(403);
			});
			cy.task('backendApiPost', {
				token:         userToken,
				path:          '/api/nginx/proxy-hosts',
				data:          proxyHost('cy-snippets-user.example.com', { snippets: ['cy-headers'] }),
				returnOnError: true,
			}).then((data) => {
				expect(data.error.code).to.equal(403);
			});
			// admins can only use snippets that exist
			cy.task('backendApiPut', {
				token:         token,
				path:          `/api/nginx/proxy-hosts/${host.id}`,
				data:          { snippets: ['cy-headers', 'cy-ghost'] },
				returnOnError: true,
			}).then((data) => {
				expect(data.error.code).to.equal(400);
				expect(data.error.message_i18n).to.equal('snippets.unknown');
			});

			cy.task('backendApiDelete', { token: token, path: `/api/nginx/proxy-hosts/${host.id}` });
			cy.task('backendApiGet', { token: token, path: '/api/nginx/snippets' }).then((rows) => {
				const row = rows.find((r) => r.name === 'cy-headers');
				cy.task('backendApiDelete', { token: token, path: `/api/nginx/snippets/${row.id}` }).then((data) => {
					expect(data).to.equal(true);
				});
			});
		});
	});

	it('Should refuse snippets whose location part can\'t cover the host', () => {
		const ownRoot = 'location / {\n  return 204;\n}';
		createSnippet({ name: 'cy-server-only', server_config: 'client_max_body_size 3m;', location_config: '' }).then((snippet) => {
			// the advanced config defines its own location: a location part on the host can't cover it
			createSnippet({ name: 'cy-loc', location_config: 'add_header X-Cy-Loc 1 always;' }).then((loc) => {
				cy.task('backendApiPost', {
					token:         token,
					path:          '/api/nginx/proxy-hosts',
					data:          proxyHost('cy-snippets-own-root.example.com', { snippets: ['cy-loc'], advanced_config: ownRoot }),
					returnOnError: true,
				}).then((data) => {
					expect(data.error.code).to.equal(400);
					expect(data.error.message_i18n).to.equal('snippets.unplaced-refused');
				});
				cy.task('backendApiDelete', { token: token, path: `/api/nginx/snippets/${loc.id}` });
			});
			// a snippet without a location part is fine there, but it can't get one while the host uses it
			cy.task('backendApiPost', {
				token: token,
				path:  '/api/nginx/proxy-hosts',
				data:  proxyHost('cy-snippets-own-root.example.com', { snippets: ['cy-server-only'], advanced_config: ownRoot }),
			}).then((host) => {
				expect(host.meta.nginx_snippets.blocked).to.deep.equal([]);
				cy.waitUntil(() => fetch('cy-snippets-own-root.example.com').then((r) => r.status === 204), { timeout: 15000, interval: 500 });
				cy.task('backendApiPut', {
					token:         token,
					path:          `/api/nginx/snippets/${snippet.id}`,
					data:          { location_config: 'add_header X-Cy-Loc 1 always;' },
					returnOnError: true,
				}).then((data) => {
					expect(data.error.code).to.equal(400);
					expect(data.error.message_i18n).to.equal('snippets.unplaced-hosts');
					expect(data.error.details.kind).to.equal('snippet_unplaced');
					expect(data.error.details.hosts.map((h) => h.id)).to.deep.equal([host.id]);
				});
				fetch('cy-snippets-own-root.example.com').then((r) => {
					expect(r.status).to.equal(204);
				});
				cy.task('backendApiDelete', { token: token, path: `/api/nginx/proxy-hosts/${host.id}` });
				cy.task('backendApiDelete', { token: token, path: `/api/nginx/snippets/${snippet.id}` });
			});
		});
	});

	it('Should log snippet changes in the audit log', () => {
		cy.task('backendApiGet', { token: token, path: '/api/audit-log' }).then((data) => {
			cy.validateSwaggerSchema('get', 200, '/audit-log', data);
			const actions = data.filter((e) => e.object_type === 'nginx-snippet').map((e) => e.action);
			expect(actions).to.include.members(['created', 'updated', 'deleted']);
		});
	});

	it('Should refuse locations that bypass a snippet, and check assets against the host\'s access list', () => {
		const refused = (data) => {
			expect(data.error.code).to.equal(400);
			expect(data.error.message_i18n).to.equal('snippets.conflict-refused');
		};
		createSnippet({
			name:            'cy-guard',
			server_config:   'location ^~ /internal/cy-guard {\n  internal;\n  return 204;\n}',
			location_config: 'auth_request /internal/cy-guard;\nadd_header X-Cy-Guard 1;',
		}).then((guard) => {
			createSnippet({
				name:            'cy-apipass',
				server_config:   'location ^~ /admin/api {\n  proxy_pass http://examplesite:80;\n}',
				location_config: '',
			}).then((apipass) => {
				const admin = location('/admin', { snippets: ['cy-guard'] });
				// a regex location in the advanced config takes /admin/x from the protected /admin
				cy.task('backendApiPost', {
					token:         token,
					path:          '/api/nginx/proxy-hosts',
					data:          proxyHost('cy-bypass-adv.example.com', {
						advanced_config: 'location ~ ^/admin/x {\n  proxy_pass http://examplesite:80;\n}',
						locations:       [admin],
					}),
					returnOnError: true,
				}).then(refused);
				// so does a location of another snippet's server part
				cy.task('backendApiPost', {
					token:         token,
					path:          '/api/nginx/proxy-hosts',
					data:          proxyHost('cy-bypass-srv.example.com', { snippets: ['cy-apipass'], locations: [admin] }),
					returnOnError: true,
				}).then(refused);
				// a custom location within the ACME challenge path of a host with snippets
				cy.task('backendApiPost', {
					token: token,
					path:  '/api/nginx/proxy-hosts',
					data:  proxyHost('cy-bypass-acme.example.com', { snippets: ['cy-guard'] }),
				}).then((host) => {
					expect(host.meta.nginx_online).to.equal(true);
					for (const tok of [userToken, token]) {
						cy.task('backendApiPut', {
							token:         tok,
							path:          `/api/nginx/proxy-hosts/${host.id}`,
							data:          { locations: [location('/.well-known/acme-challenge/x', { forward_path: '/' })] },
							returnOnError: true,
						}).then(refused);
					}
					cy.task('backendApiDelete', { token: token, path: `/api/nginx/proxy-hosts/${host.id}` });
				});
				cy.task('backendApiDelete', { token: token, path: `/api/nginx/snippets/${apipass.id}` });
			});
			cy.task('backendApiDelete', { token: token, path: `/api/nginx/snippets/${guard.id}` });
		});

		// Cache Assets: the asset location serves *.js etc. at server level, it must check the host's access list
		cy.task('backendApiPost', {
			token: token,
			path:  '/api/nginx/access-lists',
			data:  {
				name:        'cy-assets-list',
				satisfy_any: false,
				pass_auth:   false,
				items:       [],
				clients:     [{ address: '10.9.9.9', directive: 'allow' }],
			},
		}).then((list) => {
			cy.task('backendApiPost', {
				token: token,
				path:  '/api/nginx/proxy-hosts',
				data:  proxyHost('cy-assets-list.example.com', { access_list_id: list.id, caching_enabled: true }),
			}).then((host) => {
				expect(host.meta.nginx_online).to.equal(true);
				cy.waitUntil(() => fetch('cy-assets-list.example.com', '/').then((r) => r.status === 403), { timeout: 15000, interval: 500 });
				fetch('cy-assets-list.example.com', '/secret/report.js').then((r) => {
					expect(r.status).to.equal(403);
				});
				fetch('cy-assets-list.example.com', '/x.css').then((r) => {
					expect(r.status).to.equal(403);
				});
				cy.task('backendApiDelete', { token: token, path: `/api/nginx/proxy-hosts/${host.id}` });
				cy.task('backendApiDelete', { token: token, path: `/api/nginx/access-lists/${list.id}` });
			});
		});
	});

	it('Should protect a host and a custom location with an Authelia style snippet', () => {
		cy.task('exec', {
			command:           `curl --noproxy '*' -s -m 3 -o /dev/null -w '%{http_code}' http://sso-app:8088/`,
			failOnNonZeroExit: false,
		}).then((probe) => {
			if (probe.stdout.trim() !== '200') {
				cy.log('The SSO fixture (sso-auth, sso-app) is not running, skipping');
				return;
			}
			createSnippet({
				name:          'cy-sso',
				description:   'Authelia style SSO',
				server_config: [
					'location ^~ /internal/authelia/authz {',
					'  internal;',
					'  proxy_pass http://sso-auth:9091/api/authz/auth-request;',
					'  proxy_pass_request_body off;',
					'  proxy_set_header Content-Length "";',
					'  proxy_set_header X-Original-URL $scheme://$http_host$request_uri;',
					'}',
				].join('\n'),
				location_config: [
					'auth_request /internal/authelia/authz;',
					'auth_request_set $user $upstream_http_remote_user;',
					'proxy_set_header Remote-User $user;',
					'error_page 401 =302 https://auth.example.com/?rd=$scheme://$http_host$request_uri;',
				].join('\n'),
			}).then((snippet) => {
				expect(snippet.name).to.equal('cy-sso');
				const good = 'Cookie: authelia_session=good';

				// on the whole host, with "Cache Assets" (the asset location must ask too)
				cy.task('backendApiPost', {
					token: token,
					path:  '/api/nginx/proxy-hosts',
					data:  proxyHost('cy-sso.example.com', {
						forward_host:    'sso-app',
						forward_port:    8088,
						caching_enabled: true,
						snippets:        ['cy-sso'],
					}),
				}).then((host) => {
					expect(host.meta.nginx_online).to.equal(true);
					cy.waitUntil(() => fetch('cy-sso.example.com').then((r) => r.status === 302), { timeout: 15000, interval: 500 });
					fetch('cy-sso.example.com', '/page').then((r) => {
						expect(r.status).to.equal(302);
						expect(r.redirect).to.equal('https://auth.example.com/?rd=http://cy-sso.example.com/page');
					});
					fetch('cy-sso.example.com', '/app.css').then((r) => {
						expect(r.status).to.equal(302);
					});
					// a Remote-User header from the client never reaches the app
					fetch('cy-sso.example.com', '/page', [good, 'Remote-User: mallory']).then((r) => {
						expect(r.status).to.equal(200);
						const echo = JSON.parse(r.body);
						expect(echo.path).to.equal('/page');
						expect(echo.headers['remote-user']).to.equal('alice');
					});
					fetch('cy-sso.example.com', '/app.css', [good]).then((r) => {
						expect(r.status).to.equal(200);
					});
					// a user who isn't an admin can't add a regex location (it would also catch the auth_request
					// subrequest to the snippet's internal location), nor one inside that location
					const app = { forward_host: 'sso-app', forward_port: 8088 };
					for (const path of ['~ ^/', '= /internal/authelia/authz', '/internal/authelia/authz/x']) {
						cy.task('backendApiPut', {
							token:         userToken,
							path:          `/api/nginx/proxy-hosts/${host.id}`,
							data:          { locations: [location(path, app)] },
							returnOnError: true,
						}).then((data) => {
							expect(data.error.code).to.equal(403);
						});
					}
					// a location the user adds gets the host's snippets
					cy.task('backendApiPut', {
						token: userToken,
						path:  `/api/nginx/proxy-hosts/${host.id}`,
						data:  { locations: [location('/sub', app)] },
					}).then((data) => {
						expect(data.locations[0].snippets).to.deep.equal([]);
						expect(data.meta.nginx_online).to.equal(true);
					});
					cy.waitUntil(() => fetch('cy-sso.example.com', '/sub/page', [good]).then((r) => r.status === 200), { timeout: 15000, interval: 500 });
					fetch('cy-sso.example.com', '/sub/page').then((r) => {
						expect(r.status).to.equal(302);
					});
					fetch('cy-sso.example.com', '/sub/x.js').then((r) => {
						expect(r.status).to.equal(302);
					});
					fetch('cy-sso.example.com', '/page').then((r) => {
						expect(r.status).to.equal(302);
					});
					cy.task('backendApiDelete', { token: token, path: `/api/nginx/proxy-hosts/${host.id}` });
				});

				// on one custom location only
				cy.task('backendApiPost', {
					token: token,
					path:  '/api/nginx/proxy-hosts',
					data:  proxyHost('cy-sso-loc.example.com', {
						forward_host: 'sso-app',
						forward_port: 8088,
						locations:    [location('/admin', { forward_host: 'sso-app', forward_port: 8088, snippets: ['cy-sso'] })],
					}),
				}).then((host) => {
					expect(host.meta.nginx_online).to.equal(true);
					expect(host.meta.nginx_locations[0].status).to.equal('ok');
					cy.waitUntil(() => fetch('cy-sso-loc.example.com', '/admin').then((r) => r.status === 302), { timeout: 15000, interval: 500 });
					fetch('cy-sso-loc.example.com', '/').then((r) => {
						expect(r.status).to.equal(200);
						expect(JSON.parse(r.body).headers).not.to.have.property('remote-user');
					});
					fetch('cy-sso-loc.example.com', '/admin/users', [good]).then((r) => {
						expect(r.status).to.equal(200);
						expect(JSON.parse(r.body).headers['remote-user']).to.equal('alice');
					});
					// a user who isn't an admin can't take the location's snippet away: not by another spelling of
					// the path, not by a rename, and not with a location that catches its requests first
					const sso = { forward_host: 'sso-app', forward_port: 8088 };
					const keep = location('/admin', { ...sso, snippets: ['cy-sso'] });
					for (const locations of [
						[location('^~ /admin', { ...sso, snippets: [] })],
						[location('/admin/', sso)],
						[],
						[location('/admin', { ...sso, snippets: ['cy-sso'], enabled: false })],
						[keep, location('~ ^/admin', sso)],
						[keep, location('/admin/users', sso)],
						// quoted, nginx reads the modifier inside the quotes
						[keep, location('"^~/admin/"', sso)],
						[keep, location('"~^/admin"', sso)],
						[keep, location('"=/internal/authelia/authz"', sso)],
					]) {
						cy.task('backendApiPut', {
							token:         userToken,
							path:          `/api/nginx/proxy-hosts/${host.id}`,
							data:          { locations },
							returnOnError: true,
						}).then((data) => {
							expect(data.error.code).to.equal(403);
						});
					}
					// the modifier alone may change, the snippet stays
					cy.task('backendApiPut', {
						token: userToken,
						path:  `/api/nginx/proxy-hosts/${host.id}`,
						data:  { locations: [location('^~ /admin', sso)] },
					}).then((data) => {
						expect(data.locations[0].snippets).to.deep.equal(['cy-sso']);
					});
					fetch('cy-sso-loc.example.com', '/admin').then((r) => {
						expect(r.status).to.equal(302);
					});
					fetch('cy-sso-loc.example.com', '/admin/users').then((r) => {
						expect(r.status).to.equal(302);
					});
					// an admin's save that would let a location catch the auth subrequest is refused too
					cy.task('backendApiPut', {
						token:         token,
						path:          `/api/nginx/proxy-hosts/${host.id}`,
						data:          { locations: [keep, location('"=/internal/authelia/authz"', sso)] },
						returnOnError: true,
					}).then((data) => {
						expect(data.error.code).to.equal(400);
						expect(data.error.message_i18n).to.equal('snippets.conflict-refused');
					});
					// an access list with "satisfy any" and "allow all" can only restrict further where a snippet
					// applies (satisfy all): still the login, and a user can't change the list there
					cy.task('backendApiPost', {
						token: token,
						path:  '/api/nginx/access-lists',
						data:  {
							name:        'cy-sso-open',
							satisfy_any: true,
							pass_auth:   false,
							items:       [],
							clients:     [{ address: 'all', directive: 'allow' }],
						},
					}).then((list) => {
						cy.task('backendApiPut', {
							token:         userToken,
							path:          `/api/nginx/proxy-hosts/${host.id}`,
							data:          { locations: [location('^~ /admin', { ...sso, snippets: ['cy-sso'], access_list_id: list.id })] },
							returnOnError: true,
						}).then((data) => {
							expect(data.error.code).to.equal(403);
						});
						cy.task('backendApiPut', {
							token: token,
							path:  `/api/nginx/proxy-hosts/${host.id}`,
							data:  { access_list_id: list.id, locations: [location('^~ /admin', { ...sso, snippets: ['cy-sso'], access_list_id: list.id })] },
						}).then((data) => {
							expect(data.meta.nginx_online).to.equal(true);
							expect(data.meta.nginx_snippets.shadowed).to.deep.equal([]);
						});
						cy.task('backendApiGet', {
							token: token,
							path:  `/api/nginx/proxy-hosts/${host.id}`,
						}).then((data) => {
							cy.validateSwaggerSchema('get', 200, '/nginx/proxy-hosts/{hostID}', data);
						});
						cy.waitUntil(() => fetch('cy-sso-loc.example.com', '/').then((r) => r.status === 200), { timeout: 15000, interval: 500 });
						fetch('cy-sso-loc.example.com', '/admin/users').then((r) => {
							expect(r.status).to.equal(302);
						});
						fetch('cy-sso-loc.example.com', '/admin/users', [good]).then((r) => {
							expect(r.status).to.equal(200);
						});
						cy.task('backendApiDelete', { token: token, path: `/api/nginx/proxy-hosts/${host.id}` });
						cy.task('backendApiDelete', { token: token, path: `/api/nginx/access-lists/${list.id}` });
					});
				});
				cy.task('backendApiDelete', { token: token, path: `/api/nginx/snippets/${snippet.id}` });
			});

			// with its internal location as `^~`, an admin's regex location can't catch the auth subrequest
			createSnippet({
				name:            'cy-sso-pinned',
				server_config:   [
					'location ^~ /internal/authelia/authz {',
					'  internal;',
					'  proxy_pass http://sso-auth:9091/api/authz/auth-request;',
					'  proxy_pass_request_body off;',
					'  proxy_set_header Content-Length "";',
					'}',
				].join('\n'),
				location_config: 'auth_request /internal/authelia/authz;\nerror_page 401 =302 https://auth.example.com/;',
			}).then((snippet) => {
				cy.task('backendApiPost', {
					token: token,
					path:  '/api/nginx/proxy-hosts',
					data:  proxyHost('cy-sso-regex.example.com', {
						forward_host: 'sso-app',
						forward_port: 8088,
						snippets:     ['cy-sso-pinned'],
						locations:    [location('~ ^/', { forward_host: 'sso-app', forward_port: 8088 })],
					}),
				}).then((host) => {
					expect(host.meta.nginx_online).to.equal(true);
					cy.waitUntil(() => fetch('cy-sso-regex.example.com', '/page').then((r) => r.status === 302), { timeout: 15000, interval: 500 });
					fetch('cy-sso-regex.example.com', '/page', ['Cookie: authelia_session=good']).then((r) => {
						expect(r.status).to.equal(200);
					});
					cy.task('backendApiDelete', { token: token, path: `/api/nginx/proxy-hosts/${host.id}` });
				});
				cy.task('backendApiDelete', { token: token, path: `/api/nginx/snippets/${snippet.id}` });
			});
		});
	});
});
