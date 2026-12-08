import { upsertRatings } from "./db.js";

const SOURCE_URL = "https://datasets.imdbws.com";
const DATASET = "title.ratings.tsv.gz";
const TCONST_RE = /^tt\d+$/;

const FLUSH_SIZE = 1000;

export async function syncRatings(env) {
	const res = await fetch(`${SOURCE_URL}/${DATASET}`);
	if (!res.ok) {
		throw new Error(`download failed: ${res.status} ${res.statusText}`);
	}
	// Only the compressed bytes (~7 MB) are held in memory; both files are
	// decompressed and parsed as streams.
	const newGzBuffer = await res.arrayBuffer();
	const prevObject = await env.SNAPSHOTS.get(DATASET);

	const oldRows = prevObject ? readRows(prevObject.body) : emptyRows();
	const newRows = readRows(new Response(newGzBuffer).body);

	let pending = [];
	let total = 0;
	const emit = async (row) => {
		pending.push(row);
		total++;
		if (pending.length >= FLUSH_SIZE) {
			const batch = pending;
			pending = [];
			await upsertRatings(env, batch);
		}
	};

	try {
		await diffRatings(oldRows, newRows, emit);
		if (pending.length) await upsertRatings(env, pending);
	} finally {
		await Promise.allSettled([oldRows.return(), newRows.return()]);
	}
	console.log(`imdb ratings sync: ${total} changed rows`);

	// Only after every upsert succeeded; a failure leaves the old snapshot so
	// the next run re-diffs against it.
	await env.SNAPSHOTS.put(DATASET, newGzBuffer);
}

async function* emptyRows() {}

// Yields parsed rows from a gzipped TSV byte stream; header and malformed
// lines are dropped by parseRow.
async function* readRows(gzStream) {
	const reader = gzStream
		.pipeThrough(new DecompressionStream("gzip"))
		.pipeThrough(new TextDecoderStream())
		.getReader();
	let buf = "";
	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			buf += value;
			let start = 0;
			let idx;
			while ((idx = buf.indexOf("\n", start)) !== -1) {
				const row = parseRow(buf.slice(start, idx));
				if (row) yield row;
				start = idx + 1;
			}
			buf = buf.slice(start);
		}
		const last = parseRow(buf);
		if (last) yield last;
	} finally {
		await reader.cancel().catch(() => {});
	}
}

// Both files are sorted by tconst, so a single merge finds every added or
// changed row without holding a map of ~1.5M rows.
async function diffRatings(oldRows, newRows, emit) {
	let o = await oldRows.next();
	let n = await newRows.next();

	while (!o.done && !n.done) {
		const cmp = compareTconst(o.value.tconst, n.value.tconst);
		if (cmp === 0) {
			if (o.value.rating !== n.value.rating || o.value.votes !== n.value.votes) {
				await emit(n.value);
			}
			o = await oldRows.next();
			n = await newRows.next();
		} else if (cmp < 0) {
			o = await oldRows.next(); // row dropped from new file
		} else {
			await emit(n.value); // row added in new file
			n = await newRows.next();
		}
	}

	while (!n.done) {
		await emit(n.value);
		n = await newRows.next();
	}
}

// IDs are zero-padded to 7 digits and grow to 8+, so file order is by length
// first, then lexicographic. Plain string comparison would misorder them.
function compareTconst(a, b) {
	if (a.length !== b.length) return a.length - b.length;
	return a < b ? -1 : a > b ? 1 : 0;
}

function parseRow(line) {
	const tab1 = line.indexOf("\t");
	const tab2 = line.indexOf("\t", tab1 + 1);
	if (tab1 === -1 || tab2 === -1) return null;

	const tconst = line.slice(0, tab1);
	const rating = Number(line.slice(tab1 + 1, tab2));
	const votes = Number(line.slice(tab2 + 1).trimEnd());

	if (!TCONST_RE.test(tconst) || !Number.isFinite(rating) || !Number.isInteger(votes)) {
		return null;
	}
	return { tconst, rating, votes };
}
