// Objection Docs:
// http://vincit.github.io/objection.js/

import { Model } from "objection";
import db from "../db.js";
import { convertBoolFieldsToInt, convertIntFieldsToBool } from "../lib/helpers.js";
import now from "./now_helper.js";

Model.knex(db());

const boolFields = ["is_deleted"];

class NginxSnippet extends Model {
	$beforeInsert() {
		this.created_on = now();
		this.modified_on = now();

		if (typeof this.meta === "undefined") {
			this.meta = {};
		}
		for (const field of ["description", "server_config", "location_config"]) {
			if (typeof this[field] !== "string") {
				this[field] = "";
			}
		}
	}

	$beforeUpdate() {
		this.modified_on = now();
	}

	$parseDatabaseJson(json) {
		const thisJson = super.$parseDatabaseJson(json);
		return convertIntFieldsToBool(thisJson, boolFields);
	}

	$formatDatabaseJson(json) {
		const thisJson = convertBoolFieldsToInt(json, boolFields);
		return super.$formatDatabaseJson(thisJson);
	}

	static get name() {
		return "NginxSnippet";
	}

	static get tableName() {
		return "nginx_snippet";
	}

	static get jsonAttributes() {
		return ["meta"];
	}
}

export default NginxSnippet;
