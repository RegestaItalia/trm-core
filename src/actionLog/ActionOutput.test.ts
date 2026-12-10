import { Logger } from "trm-commons";
import { ACTION_OUTPUT_MAX_LINES, appendActionOutput, clearActionOutput, takeActionOutput, toActionOutputRows, toSapTimestampl, withoutActionOutput } from "./ActionOutput";

describe("action output", () => {
    const timestamp = new Date(Date.UTC(2026, 11, 10, 10, 56, 5, 123));

    beforeEach(() => clearActionOutput());

    test("captures every message logged through the logger, debug included, whatever the logger", () => {
        Logger.success("done");
        Logger.log("details", true);
        Logger.msgty("W", "careful");
        Logger.table(["a"], [["1"]]);

        const rows = takeActionOutput();

        expect(rows.map(row => [row.lineType, row.debug, row.text.replace(/^.*?   /, '')])).toEqual([
            ["OK  ", false, "done"],
            ["LOG ", true, "details"],
            ["WARN", false, "careful"],
            ["TABL", false, '["a"][["1"]]']
        ]);
        expect(takeActionOutput()).toEqual([]);
    });

    test("doesn't capture what is logged while the output is sent", async () => {
        await withoutActionOutput(async () => Logger.log("sending", true));
        appendActionOutput("ERR ", "boom");

        expect(takeActionOutput().map(row => row.text)).toEqual(["boom"]);
    });

    test("a message takes a row per text line and per 200 characters, the following rows continue it", () => {
        const rows = toActionOutputRows({ type: "ERR ", debug: false, caller: "[trm-core] install 1,2", timestamp, text: `first\n${"x".repeat(250)}\tend` });

        expect(rows.map(row => [row.text, row.cont])).toEqual([
            ["[trm-core] install 1,2   first", false],
            ["x".repeat(200), true],
            [`${"x".repeat(50)}    end`, true]
        ]);
        expect(rows.every(row => row.lineType === "ERR " && row.loggedAt === "20261210105605.1230000")).toBe(true);
    });

    test("an empty message is one empty row", () => {
        expect(toActionOutputRows({ type: "LOG ", debug: true, caller: "", timestamp, text: "" })).toEqual([
            { lineType: "LOG ", loggedAt: "20261210105605.1230000", debug: true, cont: false, text: "" }
        ]);
    });

    test("time stamps are SAP TIMESTAMPL in UTC", () => {
        expect(toSapTimestampl(new Date(Date.UTC(2026, 0, 2, 3, 4, 5, 6)))).toBe("20260102030405.0060000");
    });

    test("keeps the last lines and says how many were dropped", () => {
        for (let i = 0; i < ACTION_OUTPUT_MAX_LINES + 10; i++) {
            appendActionOutput("LOG ", `line ${i}`);
        }

        const rows = takeActionOutput();

        expect(rows[0].lineType).toBe("WARN");
        expect(rows[0].text).toMatch(/^\d+ earlier lines were dropped/);
        expect(rows[rows.length - 1].text).toBe(`line ${ACTION_OUTPUT_MAX_LINES + 9}`);
        expect(rows.length).toBeLessThanOrEqual(ACTION_OUTPUT_MAX_LINES + 1);
    });
});
