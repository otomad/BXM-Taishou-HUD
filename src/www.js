import { execFile } from "node:child_process";
import { createHudServer } from "./app.js";
import consoleColors from "./utils/console-colors.js";

const PORT = 2333;
const url = `http://localhost:${PORT}/`;
const { server } = createHudServer();

server.listen(PORT, () => {
	const colors = consoleColors.foreground;
	console.log(`  ${colors.green}➜${colors.white} Start BXM Taishou HUD Server: ${colors.yellow}${url}`);
	if (process.env.BROWSER === "none") return;

	const [command, ...args] = process.platform === "win32"
		? ["cmd.exe", "/c", "start", "", url]
		: [process.platform === "darwin" ? "open" : "xdg-open", url];
	execFile(command, args, error => {
		if (error) console.warn(`无法自动打开浏览器，请手动访问 ${url}`);
	});
});
