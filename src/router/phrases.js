import { readFile } from "node:fs/promises";

export default async function handleGetPhrases(request, response) {
	if (request.method === "GET" && request.url === "/api/phrases") {
		const content = await readFile(new URL("../phrases.json", import.meta.url), "utf8");
		response.end(content);
		return true;
	}
}
