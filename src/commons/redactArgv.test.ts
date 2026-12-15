import { redactArgv, redactSecrets } from "./redactArgv";

describe("redactArgv", () => {
    test("masks the values of options named like a secret", () => {
        expect(redactArgv(["node", "trm", "install", "pkg", "--password", "s3cret", "--registry-auth={\"token\":\"t\"}", "--user", "dev"]))
            .toEqual(["node", "trm", "install", "pkg", "--password", "***", "--registry-auth=***", "--user", "dev"]);
    });

    test("masks the values of the host's secret options, also attached to the flag", () => {
        expect(redactArgv(["trm", "-p", "s3cret", "-Axyz", "-u", "dev"], ["-p", "-A"]))
            .toEqual(["trm", "-p", "***", "-A***", "-u", "dev"]);
    });

    test("masks secret keys in JSON values", () => {
        expect(redactArgv(["trm", "--data", "{\"user\":\"dev\",\"passwd\":\"x\",\"nested\":{\"token\":\"y\"}}", "[{\"apiKey\":\"z\"}]"]))
            .toEqual(["trm", "--data", "{\"user\":\"dev\",\"passwd\":\"***\",\"nested\":{\"token\":\"***\"}}", "[{\"apiKey\":\"***\"}]"]);
    });

    test("leaves the rest as it is", () => {
        expect(redactArgv(["trm", "install", "pkg@1.0.0", "--", "-p", "{not json"], ["-p"]))
            .toEqual(["trm", "install", "pkg@1.0.0", "--", "-p", "***"]);
    });

    test("masks secret keys of an object at any depth", () => {
        expect(redactSecrets({ ashost: "host", login: { user: "dev", passwd: "x" } })).toEqual({ ashost: "host", login: { user: "dev", passwd: "***" } });
    });
});
