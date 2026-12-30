import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as flushPromises } from "node:timers/promises";

import { REPL } from "../repl.js";

const CTRL_A = "\x01";
const CTRL_B = "\x02";
const CTRL_C = "\x03";
const CTRL_D = "\x04";
const LONG_COMMAND = 'print("started")\nwhile True: pass';
const LATE_COMMAND = 'import time\nprint("started")\ntime.sleep(20)\nprint("finished")';
const RESET_COMMAND = 'import microcontroller\nprint("rebooting")\nmicrocontroller.reset()';
const RECOVERY_COMMAND = 'print("recovered")';
const POLL_MS = 50;
const CODE_TIMEOUT_MS = 15000;

async function withVirtualTime(t, promise) {
    let settled = false;
    const markSettled = () => { settled = true; };
    promise.then(markSettled, markSettled);

    for (let elapsed = 0; elapsed <= 25000; elapsed += POLL_MS) {
        await flushPromises();
        if (settled) return promise;
        t.mock.timers.tick(POLL_MS);
    }

    assert.fail("REPL operation did not settle");
}

async function simulateBoard(t, execute, { rejectWritesAfterReset = false, acknowledge = true } = {}) {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });

    const repl = new REPL();
    const writes = [];
    const executions = [];
    const receive = data => repl.onSerialReceive({ data });
    let raw = false;
    let running = false;
    let reset = false;
    let reloads = 0;
    let code = "";

    const complete = async (stdout = "", stderr = "", { promptDelay = 0 } = {}) => {
        let response = `${stdout}${CTRL_D}${stderr}${CTRL_D}`;
        if (promptDelay) {
            await receive(response);
            await new Promise(resolve => setTimeout(resolve, promptDelay));
            response = "";
        }
        running = false;
        await receive(`${response}>`);
    };

    repl.serialTransmit = async data => {
        writes.push(data);
        if (reset) {
            if (rejectWritesAfterReset) throw new Error("serial transport closed");
            return;
        }
        if (running) {
            if (data === CTRL_C) setTimeout(() => void complete("", "KeyboardInterrupt\r\n"), 150);
            return;
        }

        switch (data) {
            case CTRL_A:
                raw = true;
                await receive("\r\nraw REPL; CTRL-B to exit\r\n>");
                break;
            case CTRL_B:
                raw = false;
                await receive("\r\n>>> ");
                break;
            case CTRL_C:
                if (!raw) await receive("\r\n>>> ");
                break;
            case CTRL_D:
                if (!raw) {
                    reloads++;
                    break;
                }
                running = true;
                executions.push(Date.now());
                if (acknowledge) await receive("OK");
                await execute(code, { complete, receive, reboot: () => { reset = true; } });
                break;
            default:
                assert.ok(raw, "code must be sent to the raw REPL");
                code = data.trimEnd();
        }
    };

    await receive("\r\n>>> ");
    const reconnect = async () => {
        reset = false;
        raw = false;
        running = false;
        await receive("\r\n>>> ");
    };
    return { repl, writes, executions, complete, reconnect, isRaw: () => raw, reloads: () => reloads };
}

for (const { description, finishesLate } of [
    { description: "interrupts a still-running command in raw mode", finishesLate: false },
    { description: "recovers after the first command completes late", finishesLate: true },
]) {
    test(`a timed-out command preserves stdout and the next request ${description}`, async t => {
        const { repl, writes, executions, complete } = await simulateBoard(
            t, async (code, { complete, receive }) => {
                if (code === LONG_COMMAND) {
                    await receive("started\r\n");
                } else {
                    assert.equal(code, RECOVERY_COMMAND);
                    await complete("recovered\r\n");
                }
            },
        );

        assert.equal(await withVirtualTime(t, repl.runCode(LONG_COMMAND)), "started\r\n");
        assert.equal(Date.now() - executions[0], CODE_TIMEOUT_MS);
        assert.deepEqual(writes, [CTRL_C, CTRL_A, LONG_COMMAND + "\n", CTRL_D]);

        const recoveryStart = writes.length;
        if (finishesLate) await complete("late output\r\n");
        assert.equal(await withVirtualTime(t, repl.runCode(RECOVERY_COMMAND)), "recovered\r\n");
        if (!finishesLate) {
            assert.deepEqual(writes.slice(recoveryStart, recoveryStart + 2), [CTRL_C, CTRL_B]);
        } else {
            assert.equal(writes[recoveryStart], CTRL_B);
        }
        assert.equal(repl.terminalOutput, true);
    });
}

test("a reset status update before the acknowledgement does not cause another write", async t => {
    const { repl, writes } = await simulateBoard(t, async (code, { receive, reboot }) => {
        assert.equal(code, RESET_COMMAND);
        reboot();
        await receive("\x1b]0;CircuitPython REPL\x1b\\");
    }, { acknowledge: false, rejectWritesAfterReset: true });

    assert.equal(await withVirtualTime(t, repl.runCode(RESET_COMMAND)), "");
    assert.deepEqual(writes, [CTRL_C, CTRL_A, RESET_COMMAND + "\n", CTRL_D]);
});

test("the same REPL instance can run another command after the board reconnects", async t => {
    const { repl, reconnect } = await simulateBoard(t, async (code, { complete, reboot }) => {
        if (code === RESET_COMMAND) {
            reboot();
        } else {
            assert.equal(code, RECOVERY_COMMAND);
            await complete("recovered\r\n");
        }
    }, { rejectWritesAfterReset: true });

    assert.equal(await withVirtualTime(t, repl.runCode(RESET_COMMAND)), "");
    await reconnect();
    assert.equal(await withVirtualTime(t, repl.runCode(RECOVERY_COMMAND)), "recovered\r\n");
});

test("a soft restart after a raw timeout reloads from the friendly prompt", async t => {
    const { repl, writes, reloads } = await simulateBoard(t, async (code, { receive }) => {
        assert.equal(code, LONG_COMMAND);
        await receive("started\r\n");
    });

    assert.equal(await withVirtualTime(t, repl.runCode(LONG_COMMAND)), "started\r\n");
    const restartStart = writes.length;
    await withVirtualTime(t, repl.softRestart());
    assert.deepEqual(writes.slice(restartStart), [CTRL_C, CTRL_B, CTRL_D]);
    assert.equal(reloads(), 1);
});

test("stopping a timed-out command restores the friendly prompt without rebooting", async t => {
    const { repl, writes, isRaw, reloads } = await simulateBoard(t, async (code, { receive }) => {
        assert.equal(code, LONG_COMMAND);
        await receive("started\r\n");
    });

    assert.equal(await withVirtualTime(t, repl.runCode(LONG_COMMAND)), "started\r\n");
    assert.equal(isRaw(), true);
    const interruptStart = writes.length;

    await withVirtualTime(t, repl.interruptCode());
    assert.equal(isRaw(), false);
    assert.deepEqual(writes.slice(interruptStart, interruptStart + 2), [CTRL_C, CTRL_B]);

    await withVirtualTime(t, repl.interruptCode());
    assert.equal(isRaw(), false);
    assert.equal(reloads(), 0);
});

test("a timed-out command that finishes on its own restores the friendly prompt", async t => {
    const { repl, writes, executions, isRaw } = await simulateBoard(t, async (code, { complete, receive }) => {
        assert.equal(code, LATE_COMMAND);
        await receive("started\r\n");
        setTimeout(() => void complete("finished\r\n", "", { promptDelay: POLL_MS }), 20000);
    });

    assert.equal(await withVirtualTime(t, repl.runCode(LATE_COMMAND)), "started\r\n");
    assert.equal(isRaw(), true);
    assert.equal(Date.now() - executions[0], CODE_TIMEOUT_MS);
    const timeoutWrites = writes.length;

    t.mock.timers.tick(20000 - CODE_TIMEOUT_MS - 1);
    await flushPromises();
    assert.equal(writes.length, timeoutWrites);

    t.mock.timers.tick(1);
    await flushPromises();
    assert.equal(isRaw(), true);
    assert.equal(writes.length, timeoutWrites);

    t.mock.timers.tick(POLL_MS);
    await flushPromises();
    assert.equal(isRaw(), false);
    assert.deepEqual(writes.slice(timeoutWrites), [CTRL_B]);
});

test("a stalled raw mode write times out without resuming code when it eventually settles", async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const repl = new REPL();
    const writes = [];
    let releaseWrite;
    repl.serialTransmit = data => {
        writes.push(data);
        return new Promise(resolve => { releaseWrite = resolve; });
    };

    await assert.rejects(withVirtualTime(t, repl.execRawMode(RECOVERY_COMMAND)), /Timed out waiting for the raw REPL prompt/);
    releaseWrite();
    await flushPromises();
    assert.deepEqual(writes, [CTRL_A]);
});

for (const { description, rejectWritesAfterReset } of [
    { description: "when the transport goes silent", rejectWritesAfterReset: false },
    { description: "when the transport rejects later writes", rejectWritesAfterReset: true },
]) {
    test(`reset returns captured stdout without sending more commands ${description}`, async t => {
        const { repl, writes, executions } = await simulateBoard(t, async (code, { receive, reboot }) => {
            assert.equal(code, RESET_COMMAND);
            await receive("rebooting\r\n");
            reboot();
        }, { rejectWritesAfterReset });

        assert.equal(await withVirtualTime(t, repl.runCode(RESET_COMMAND)), "rebooting\r\n");
        assert.equal(Date.now() - executions[0], CODE_TIMEOUT_MS);
        assert.deepEqual(writes, [CTRL_C, CTRL_A, RESET_COMMAND + "\n", CTRL_D]);
        assert.equal(repl.terminalOutput, true);
    });
}
