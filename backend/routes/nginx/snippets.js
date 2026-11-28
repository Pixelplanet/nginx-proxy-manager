import express from "express";
import internalNginxSnippet from "../../internal/nginx-snippet.js";
import jwtdecode from "../../lib/express/jwt-decode.js";
import apiValidator from "../../lib/validator/api.js";
import validator from "../../lib/validator/index.js";
import { debug, express as logger } from "../../logger.js";
import { getValidationSchema } from "../../schema/index.js";

const router = express.Router({
	caseSensitive: true,
	strict: true,
	mergeParams: true,
});

// A save regenerates every host that uses the snippet and runs nginx -t
const REQUEST_TIMEOUT_MS = 5 * 60 * 1000;

const longRequest = (req, res) => {
	req.setTimeout(REQUEST_TIMEOUT_MS);
	res.setTimeout(REQUEST_TIMEOUT_MS);
};

/**
 * /api/nginx/snippets
 */
router
	.route("/")
	.options((_, res) => {
		res.sendStatus(204);
	})
	.all(jwtdecode())

	/**
	 * GET /api/nginx/snippets
	 */
	.get(async (req, res, next) => {
		try {
			const data = await validator(
				{
					additionalProperties: false,
					properties: {
						query: {
							$ref: "common#/properties/query",
						},
					},
				},
				{
					query: typeof req.query.query === "string" ? req.query.query : null,
				},
			);
			const rows = await internalNginxSnippet.getAll(res.locals.access, data.query);
			res.status(200).send(rows);
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	})

	/**
	 * POST /api/nginx/snippets
	 */
	.post(async (req, res, next) => {
		try {
			longRequest(req, res);
			const payload = await apiValidator(getValidationSchema("/nginx/snippets", "post"), req.body);
			const result = await internalNginxSnippet.create(res.locals.access, payload);
			res.status(201).send(result);
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	});

/**
 * POST /api/nginx/snippets/test
 *
 * Checks a snippet as a save would, without saving it
 */
router
	.route("/test")
	.options((_, res) => {
		res.sendStatus(204);
	})
	.all(jwtdecode())
	.post(async (req, res, next) => {
		try {
			longRequest(req, res);
			const payload = await apiValidator(getValidationSchema("/nginx/snippets/test", "post"), req.body);
			const result = await internalNginxSnippet.test(res.locals.access, payload);
			res.status(200).send(result);
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	});

/**
 * /api/nginx/snippets/123
 */
router
	.route("/:snippet_id")
	.options((_, res) => {
		res.sendStatus(204);
	})
	.all(jwtdecode())

	/**
	 * GET /api/nginx/snippets/123
	 */
	.get(async (req, res, next) => {
		try {
			const data = await validator(
				{
					required: ["snippet_id"],
					additionalProperties: false,
					properties: {
						snippet_id: {
							$ref: "common#/properties/id",
						},
					},
				},
				{
					snippet_id: req.params.snippet_id,
				},
			);
			const row = await internalNginxSnippet.get(res.locals.access, {
				id: Number.parseInt(data.snippet_id, 10),
			});
			res.status(200).send(row);
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	})

	/**
	 * PUT /api/nginx/snippets/123
	 */
	.put(async (req, res, next) => {
		try {
			longRequest(req, res);
			const payload = await apiValidator(getValidationSchema("/nginx/snippets/{snippetID}", "put"), req.body);
			payload.id = Number.parseInt(req.params.snippet_id, 10);
			const result = await internalNginxSnippet.update(res.locals.access, payload);
			res.status(200).send(result);
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	})

	/**
	 * DELETE /api/nginx/snippets/123
	 */
	.delete(async (req, res, next) => {
		try {
			const result = await internalNginxSnippet.delete(res.locals.access, {
				id: Number.parseInt(req.params.snippet_id, 10),
			});
			res.status(200).send(result);
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	});

export default router;
