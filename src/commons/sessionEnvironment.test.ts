import * as os from "os";
import { Logger } from "trm-commons";
import { getSessionEnvironment, logSessionEnvironment } from "./sessionEnvironment";
import { setHostInfo, setSessionId } from "./session";

describe("session environment", () => {
    afterEach(() => jest.restoreAllMocks());

    test("names the host, versions, OS, user, machine, command line, plugins and connection, secrets masked", () => {
        setSessionId("session-env");
        setHostInfo({ name: "trm-client", version: "14.5.0", argv: ["node", "trm", "install", "pkg", "-p", "s3cret"], secretOptions: ["-p"] });

        const lines = getSessionEnvironment(() => "RFCSystemConnector {\"ashost\":\"host\"}, system A4H, user DEV");

        expect(lines).toEqual(expect.arrayContaining([
            "TRM session session-env",
            "Host: trm-client 14.5.0",
            `Node.js: ${process.version} (${process.platform} ${process.arch})`,
            `OS user: ${os.userInfo().username}`,
            `Hostname: ${os.hostname()}`,
            "Command line: node trm install pkg -p ***",
            "Plugins: none",
            "Connection: RFCSystemConnector {\"ashost\":\"host\"}, system A4H, user DEV"
        ]));
        expect(lines.find(line => line.startsWith("trm-core: "))).toMatch(/^trm-core: \d+\.\d+\.\d+/);
        expect(lines.find(line => line.startsWith("OS: "))).toContain(os.release());
        expect(lines.join("\n")).not.toContain("s3cret");
    });

    test("a connection that can't be described is unknown", () => {
        expect(getSessionEnvironment(() => { throw new Error("not connected"); })).toContain("Connection: unknown");
    });

    test("is logged once per session, as debug messages", () => {
        const log = jest.spyOn(Logger, "log").mockImplementation(() => undefined as never);

        logSessionEnvironment();
        logSessionEnvironment();

        expect(log.mock.calls.length).toBe(getSessionEnvironment().length);
        expect(log.mock.calls.every(call => call[1] === true)).toBe(true);
    });
});
