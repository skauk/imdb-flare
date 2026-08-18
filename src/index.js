/**
 * Daily sync of IMDB's title.ratings.tsv.gz into D1.
 *
 * - Run `npm run dev` to start a local dev server
 * - Run `curl "http://localhost:8787/__scheduled?cron=0+5+*+*+*"` to trigger the sync locally
 * - Run `npm run deploy` to publish
 */

import { getRating } from "./db.js";
import { syncRatings } from "./cron.js";
import { renderBadge } from "./image.jsx";

const TCONST_ROUTE_RE = /^\/(tt\d+)\.(png|json)$/;
const HEADERS = {
	"content-type": "image/png",
	"cache-control": "public, max-age=10800",
};

export default {
	async fetch(req, env, ctx) {
		const cache = caches.default;
		const cacheKey = new Request(req.url, req);
		const url = new URL(req.url);
		const match = url.pathname.match(TCONST_ROUTE_RE);
		const [, tconst, ext] = match ?? [];

		if (match && ext === "json") {
			const row = await getRating(env, tconst);
			if (!row) return Response.json({ error: "not found" }, { status: 404 });
			return Response.json({ tconst, averageRating: row.averageRating, numVotes: row.numVotes });
		}

		if (match) {
			let response = await cache.match(cacheKey);

			if (!response) {
				const row = await getRating(env, tconst);
				const buffer = await renderBadge(row).arrayBuffer();
				response = new Response(buffer, { headers: HEADERS });
				ctx.waitUntil(cache.put(cacheKey, response.clone()));
			}

			return response;
		}

		return new Response(null, { status: 404 });
	},

	async scheduled(event, env, ctx) {
		ctx.waitUntil(syncRatings(env));
	},
};
