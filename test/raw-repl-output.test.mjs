import assert from "node:assert/strict";
import test from "node:test";

import {REPL} from "../repl.js";

const MODE_NORMAL = 1;
const MODE_RAW = 2;
const RAW_BANNER = "raw REPL; CTRL-B to exit";

function replWaitingForRawResponse() {
    const repl = new REPL();
    repl._mode = MODE_RAW;
    repl._pythonCodeRunning = true;

    repl._serialInputBuffer.append("\r\nraw REPL; CTRL-B to exit\r\n>");
    repl._serialInputBuffer.readUntil(/raw REPL; CTRL-B to exit/);
    repl._serialInputBuffer.readUntil(">");

    return repl;
}

async function receiveRawResponse(repl, chunks) {
    for (const chunk of chunks) {
        repl._serialInputBuffer.append(chunk);
        await repl._checkCodeRunning();
    }
}

test("raw output containing a friendly prompt is treated as output", async () => {
    const repl = replWaitingForRawResponse();

    await receiveRawResponse(repl, [
        "OKbefore >>> after\r\n\x04\x04>",
    ]);

    assert.equal(repl._mode, MODE_RAW);
    assert.equal(repl._pythonCodeRunning, false);
    assert.equal(repl.getCodeOutput(), "before >>> after\r\n");
});

test("a complete friendly prompt line in raw output is treated as output", async () => {
    const repl = replWaitingForRawResponse();

    await receiveRawResponse(repl, [
        "OKbefore\r\n>>> \r\nafter\r\n\x04\x04>",
    ]);

    assert.equal(repl._mode, MODE_RAW);
    assert.equal(repl._pythonCodeRunning, false);
    assert.equal(repl.getCodeOutput(), "before\r\n>>> \r\nafter\r\n");
});

test("prompt-like startup text in raw output does not trigger mode detection", async () => {
    const repl = replWaitingForRawResponse();

    await receiveRawResponse(repl, [
        "OKPress any key to enter the REPL.\r\n\x04\x04>",
    ]);

    assert.equal(repl._mode, MODE_RAW);
    assert.equal(repl._pythonCodeRunning, false);
    assert.equal(repl.getCodeOutput(), "Press any key to enter the REPL.\r\n");
});

test("raw response acknowledgement may be split across serial chunks", async () => {
    const repl = replWaitingForRawResponse();

    await receiveRawResponse(repl, ["O"]);
    assert.equal(repl._pythonCodeRunning, true);
    assert.equal(repl._serialInputBuffer.getRemainingByteCount(), 1);

    await receiveRawResponse(repl, ["Koutput\r\n", "\x04", "\x04", ">"]);

    assert.equal(repl._mode, MODE_RAW);
    assert.equal(repl._pythonCodeRunning, false);
    assert.equal(repl.getCodeOutput(), "output\r\n");
});

test("raw execution sends one Ctrl+A and waits for the complete prompt", async () => {
    const repl = new REPL();
    const sent = [];
    const code = "print('CLUE')\n";
    const promptChunks = [RAW_BANNER, "\r\n", ">"];
    repl._mode = MODE_NORMAL;
    repl._serialInputBuffer.append(RAW_BANNER + "\r\n>\r\n>>> ");
    repl.serialTransmit = async data => {
        sent.push(data);
        if (data === "\x04") repl._serialInputBuffer.append("OKCLUE\r\n\x04\x04>");
        if (data === "\x02") repl._serialInputBuffer.append("\r\n>>> ");
    };
    repl._sleep = async () => {
        assert.deepEqual(sent, ["\x01"]);
        assert.ok(promptChunks.length, "unexpected wait after the complete prompt");
        repl._serialInputBuffer.append(promptChunks.shift());
    };
    repl._waitForCodeExecution = async () => repl._checkCodeRunning();

    assert.equal(await repl.execRawMode(code), "CLUE\r\n");
    assert.deepEqual(sent, ["\x01", code, "\x04", "\x02"]);
    assert.equal(repl._mode, MODE_NORMAL);
});

test("a missing raw prompt stops before code and leaves a subsequent retry usable", async t => {
    const repl = new REPL();
    const sent = [];
    let now = 0;
    t.mock.method(Date, "now", () => now);
    repl._mode = MODE_NORMAL;
    repl.getToPrompt = async () => {};
    repl._sleep = async ms => { now += ms; };
    repl.serialTransmit = async data => {
        sent.push(data);
        repl._serialInputBuffer.append(RAW_BANNER + "\r\n");
    };

    await assert.rejects(repl.runCode("print('CLUE')"), /Timed out waiting for the raw REPL prompt/);
    assert.deepEqual(sent, ["\x01"]);
    assert.equal(repl.terminalOutput, true);

    // A late tail from the timed-out attempt must not satisfy the next entry.
    repl._serialInputBuffer.append(">");
    repl.serialTransmit = async data => {
        sent.push(data);
        if (data === "\x01") repl._serialInputBuffer.append(RAW_BANNER + "\r\n>");
        if (data === "\x04") repl._serialInputBuffer.append("OKCLUE\r\n\x04\x04>");
        if (data === "\x02") repl._serialInputBuffer.append("\r\n>>> ");
    };
    repl._waitForCodeExecution = async () => repl._checkCodeRunning();
    assert.equal(await repl.runCode("print('CLUE')"), "CLUE\r\n");
    assert.deepEqual(sent, ["\x01", "\x01", "print('CLUE')\n", "\x04", "\x02"]);
});

test("normal-mode prompt detection is unchanged", async () => {
    const repl = new REPL();
    repl._mode = MODE_NORMAL;
    repl._pythonCodeRunning = true;
    repl._serialInputBuffer.append(">>> ");

    await repl._checkCodeRunning();

    assert.equal(repl._mode, MODE_NORMAL);
    assert.equal(repl._pythonCodeRunning, false);
});
