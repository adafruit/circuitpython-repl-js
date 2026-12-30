const CHAR_CTRL_A = '\x01';
const CHAR_CTRL_B = '\x02';
const CHAR_CTRL_C = '\x03';
const CHAR_CTRL_D = '\x04';
const CHAR_TITLE_START = "\x1b]0;";
const CHAR_TITLE_END = "\x1b\\";
const CHAR_SNAKE = "🐍";

const MODE_NORMAL = 1;
const MODE_RAW = 2;
const MODE_PRE_PROMPT = 3;

const TYPE_DIR = 16384;
const TYPE_FILE = 32768;
const DEBUG = false;

export const LINE_ENDING_CRLF = "\r\n";
export const LINE_ENDING_LF = "\n";

// Default timeouts in milliseconds (can be overridden with properties)
const PROMPT_TIMEOUT = 20000;
const CODE_EXECUTION_TIMEOUT = 15000;
const CODE_INTERRUPT_TIMEOUT = 5000;
const PROMPT_CHECK_INTERVAL = 50;
const PARTIAL_TOKEN_TIMEOUT = 250;
const MODE_CHANGE_TIMEOUT = 3000;

const REGEX_PROMPT_RAW_MODE = /raw REPL; CTRL-B to exit\r?\n>/;
const REGEX_PROMPT_NORMAL_MODE = />>> /;
const REGEX_PRE_PROMPT = /Press any key to enter the REPL./;

const modes = [
    "Unknown",
    "Normal",
    "Raw",
    "Pre-Prompt",
];

// Class to use python code to get file information
// We want to do stuff like writing files, reading files, and listing files
export class FileOps {
    constructor(repl, checkReadOnly=true) {
        this._repl = repl;
        this._isReadOnly = null;
        this._doCheckReadOnly = checkReadOnly;
    }

    async _checkReadOnly() {
        if (!this._doCheckReadOnly) {
            return;
        }

        if (this._isReadOnly == null) {
            this._isReadOnly = await this.isReadOnly();
        }

        if (this._isReadOnly) {
            throw new Error("File System is Read Only. Try disabling or ejecting the drive.");
        }
    }

    async _checkReplErrors() {
        let error = this._repl.getErrorOutput();
        if (error) {
            console.error("Python Error - " + error.type + ": " + error.message);
            this._repl.writeErrorToTerminal(error.raw);
            if (error.type == "OSError" && error.errno == 30) {
                this._isReadOnly = true;
                // Throw an error if needed
                await this._checkReadOnly();
            }
        }

        return error;
    }

    // Write a file to the device path with contents beginning at offset. Modification time can be set and if raw is true, contents is written as binary
    async _writeRawFile(path, contents, offset=0, modificationTime=null) {
        let byteString = "";
        // Contents needs to be converted from a ArrayBuffer to a byte string
        let view = new Uint8Array(contents);
        for (let byte of view) {
            byteString += String.fromCharCode(byte);
        }
        contents = btoa(byteString);  // Convert binary string to base64

        let code = `
import os
import binascii
with open("${path}", "wb") as f:
    f.seek(${offset})
    byte_string = binascii.a2b_base64("${contents}")
    f.write(byte_string)
`;

        if (modificationTime) {
            modificationTime = Math.floor(modificationTime / 1000);
            code += `os.utime("${path}", (${modificationTime}, ${modificationTime}))\n`;
        }
        await this._repl.runCode(code);
    }

    async _writeTextFile(path, contents, offset=0, modificationTime=null) {
        // The contents needs to be converted from a UInt8Array to a string
        contents = String.fromCharCode.apply(null, contents);
        // Preserve slashes and slash chracters (must be first)
        contents = contents.replace(/\\/g, '\\\\');
        // Preserve quotes
        contents = contents.replace(/"/g, '\\"');

        let code = `
import os
with open("${path}", "w") as f:
    f.seek(${offset})
    f.write("""${contents}""")
`;

        if (modificationTime) {
            modificationTime = Math.floor(modificationTime / 1000);
            code += `os.utime("${path}", (${modificationTime}, ${modificationTime}))\n`;
        }
        await this._repl.runCode(code);
    }

    // Write a file to the device path with contents beginning at offset. Modification time can be set and if raw is true, contents is written as binary
    async writeFile(path, contents, offset=0, modificationTime=null, raw=false) {
        if (raw) {
            await this._writeRawFile(path, contents, offset, modificationTime);
        } else {
            await this._writeTextFile(path, contents, offset, modificationTime);
        }
    }

    async _readRawFile(path) {
        try {
            let code = `
import binascii
with open("${path}", "rb") as f:
    byte_string = f.read()
    print(binascii.b2a_base64(byte_string, False))
`;

            let result = await this._repl.runCode(code);
            if (await this._checkReplErrors()) {
                return null;
            }

            // strip the b, ending newline, and quotes from the beginning and end
            let sliceStart = result.indexOf("b'") + 2;
            let sliceEnd = result.lastIndexOf("'");
            result = result.slice(sliceStart, sliceEnd);

            // convert the base64 string to an ArrayBuffer. Each byte of the Array buffer is a byte of the file with a value between 0-255
            result = atob(result);  // Convert base64 to binary string
            let length = result.length;
            let buffer = new ArrayBuffer(length);
            let view = new Uint8Array(buffer);
            for (let i = 0; i < length; i++) {
                view[i] = result.charCodeAt(i);
            }

            result = new Blob([buffer]);
            return result;
        } catch(error) {
            return null;
        }
    }

    async _readTextFile(path) {
        try {
            // Read and print out the contents of the file within backtick delimiters
            let code = `
with open("${path}", "r") as f:
    print("\`" + f.read() + "\`")
`;
            let result = await this._repl.runCode(code);
            if (await this._checkReplErrors()) {
                return null;
            }

            // Strip down to code within first and last backtick delimiters
            let sliceStart = result.indexOf("`") + 1;
            let sliceEnd = result.lastIndexOf("`");
            result = result.slice(sliceStart, sliceEnd);

            return result;
        } catch(error) {
            return null;
        }
    }

    // Read a file from the device
    async readFile(path, raw=false) {
        let result;

        if (raw) {
            result = await this._readRawFile(path);
        } else {
            result = await this._readTextFile(path);
        }

        return result;
    }

    // List files using paste mode on the device returning the result as a javascript array
    // We need the file name, whether or not it is a directory, file size and file date
    async listDir(path) {
        // Mask sure path has a trailing slash
        if (path[path.length - 1] != "/") {
            path += "/";
        }

        let code = `
import os
import time
contents = os.listdir("${path}")
for item in contents:
    result = os.stat("${path}" + item)
    print(item, result[0], result[6], result[9])
`;
        const result = await this._repl.runCode(code);
        let contents = [];
        if (!result) {
            return contents;
        }
        for (let line of result.split("\n")) {
            if (line.length > 0) {
                let [name, isDir, fileSize, fileDate] = line.split(" ");
                contents.push({
                    path: name,
                    isDir: isDir == TYPE_DIR,
                    fileSize: parseInt(fileSize),
                    fileDate: parseInt(fileDate) * 1000,
                });
            }
        }
        return contents;
    }

    async isReadOnly() {
        // MicroPython doesn't have storage, but also doesn't have a CIRCUITPY drive
        let code = `
try:
    import storage
    print(storage.getmount("/").readonly)
except ImportError:
    print(False)
`;
        let result = await this._repl.runCode(code);
        let isReadOnly = result.match("True") != null;

        return isReadOnly;
    }

    async makeDir(path, modificationTime=null) {
        await this._checkReadOnly();
        let code = `
import os
os.mkdir("${path}")
`;
        if (modificationTime) {
            modificationTime = Math.floor(modificationTime / 1000);
            code += `os.utime("${path}", (${modificationTime}, ${modificationTime}))\n`;
        }
        await this._repl.runCode(code);
        await this._checkReplErrors();
    }

    async delete(path) {
        await this._checkReadOnly();
        let code = `
import os
stat = os.stat("${path}")
if stat[0] == ${TYPE_FILE}:
    os.remove("${path}")
else:
    os.rmdir("${path}")
`;
        await this._repl.runCode(code);
        await this._checkReplErrors();
    }

    async move(oldPath, newPath) {
        await this._checkReadOnly();
        // we need to check if the new path already exists
        // Return true on success and false on failure

        let code = `
import os
os.rename("${oldPath}", "${newPath}")
`;
        await this._repl.runCode(code);
        let error = await this._checkReplErrors();

        return !error;
    }
}

class InputBuffer {
    constructor() {
        this._buffer = "";
        this._pointer = 0;
        this.lineEnding = LINE_ENDING_CRLF;
    }

    append(data) {
        this._buffer += data;
    }

    get() {
        return this._buffer;
    }

    clear() {
        this._buffer = "";
        this._pointer = 0;
    }

    readLine(advancePointer = true) {
        let lines = this.getLines();
        if (this._buffer.slice(this._pointer).length == 0) {
            return null;
        }
        if (advancePointer) {
            this._pointer += lines[0].length + this.lineEnding.length;
        }
        return lines[0];
    }

    readLastLine() {
        let lines = this.getLines();
        if (this._buffer.slice(this._pointer).length == 0) {
            return null;
        }

        return lines[lines.length - 1];
    }

    getRemainingBuffer() {
        // Let the result contain a slice of the buffer from the pointer to the end
        let result = this._buffer.slice(this._pointer);
        this._pointer += result.length;
        return result;
    }

    getRemainingByteCount() {
        return this._buffer.length - this._pointer;
    }

    readExactly(byteCount) {
        let bytes = this._buffer.slice(this._pointer, this._pointer + byteCount);
        this._pointer += byteCount;
        return bytes;
    }

    readUntil(value) {
        // Read bytes using until the value is found
        let currentOffset = this._pointer;
        let bytes = this.readExactly(1);
        let newByte = ' ';
        // Continue to read 1 byte at a time until the last x bytes match the value
        while (!bytes.match(value) && newByte.length > 0) {
            newByte = this.readExactly(1);
            bytes += newByte;
        }
        if (newByte.length == 0) {
            // Buffer end reached, reset the prompt check pointer to the end
            this._pointer = currentOffset;
            return false;
        }

        return true;
    }

    movePointer(offset) {
        if (offset < this._pointer) {
            return;
        } else if (offset > this._buffer.length) {
            offset = this._buffer.length;
        }
        this._pointer = offset;
    }

    getLines(allLines = false) {
        let buffer = this._buffer;
        if (!allLines) {
            buffer = buffer.slice(this._pointer);
        }
        return buffer.split(this.lineEnding);
    }

    getPointerPosition() {
        return this._pointer;
    }
}

export class REPL {
    constructor() {
        this._pythonCodeRunning = false;
        this._codeOutput = '';
        this._errorOutput = '';
        this._serialInputBuffer = new InputBuffer();
        this._checkingPrompt = false;
        this._titleMode = false;
        this.promptTimeout = PROMPT_TIMEOUT;
        this.promptCheckInterval = PROMPT_CHECK_INTERVAL;
        this.title = '';
        this.serialTransmit = null;
        this._inputLineEnding = LINE_ENDING_CRLF;   // The line ending the REPL returns
        this._outputLineEnding = LINE_ENDING_LF;     // The line ending for the code result
        this._tokenQueue = [];
        this._mode = null;
        this._codeCheckPointer = 0; // Used for looking at code output
        this._promptCheckPointer = 0; // Used for looking at prompt output/control characters
        this._checkpointCount = 0;
        this._rawByteCount = 0;
        this._timedOutRawCommand = false;
        this._rawExitPromise = null;
        this._partialToken = "";
        this._partialTokenTimeoutId = null;
        this.terminalOutput = true;
    }

    //// Abstract Functions ////
    setTitle(title, append=false) {
        return;
    }

    writeToTerminal(data) {
        return;
    }

    //// Utility Functions ////

    _writeToTerminal(data) {
        if (this.terminalOutput) {
            this.writeToTerminal(data);
        }
    }

    writeErrorToTerminal(data) {
        this.writeToTerminal(`\x1b[91m${data}\x1b[0m`);
    }

    _sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    _timeout(callback, ms) {
        return Promise.race([callback(), this._sleep(ms).then(() => {throw Error("Timed Out");})]);
    }

    _regexEscape(regexString) {
        return regexString.replace(/\\/, "\\\\");
    }

    // Split a string up by full title start and end character sequences
    _tokenize(string) {
        const tokenRegex = new RegExp("(" + this._regexEscape(CHAR_TITLE_START) + "|" + this._regexEscape(CHAR_TITLE_END) + ")", "gi");
        return string.split(tokenRegex);
    }

    // Return the longest suffix that could be the beginning of a title
    // delimiter. Only this suffix needs to be held for the next serial chunk.
    _getPartialTokenSuffix(data) {
        const maxLength = Math.max(CHAR_TITLE_START.length, CHAR_TITLE_END.length) - 1;
        for (let length = Math.min(maxLength, data.length); length > 0; length--) {
            const suffix = data.slice(-length);
            if (CHAR_TITLE_START.startsWith(suffix) || CHAR_TITLE_END.startsWith(suffix)) {
                return suffix;
            }
        }
        return "";
    }

    _clearPartialTokenTimeout() {
        if (this._partialTokenTimeoutId !== null) {
            clearTimeout(this._partialTokenTimeoutId);
            this._partialTokenTimeoutId = null;
        }
    }

    _schedulePartialTokenFlush() {
        this._partialTokenTimeoutId = setTimeout(() => {
            this._partialTokenTimeoutId = null;
            if (!this._partialToken) {
                return;
            }

            this._tokenQueue.push(this._partialToken);
            this._partialToken = "";
            this._processQueuedTokens();
        }, PARTIAL_TOKEN_TIMEOUT);
    }

    _parseTitleInfo(regex) {
        if (this.title) {
            let matches = this.title.match(regex);
            if (matches && matches.length >= 2) {
                return matches[1];
            }
        }

        return null;
    }

    async _detectCurrentMode() {
        // Go through the buffer and detect the last mode change
        let buffer = this._serialInputBuffer.get();

        const rawModRegex = new RegExp(REGEX_PROMPT_RAW_MODE, 'g');
        const normalModRegex = new RegExp(REGEX_PROMPT_NORMAL_MODE, 'g');
        const prePromptRegex = new RegExp(REGEX_PRE_PROMPT, 'g');

        let lastRawPosition = this._findLastRegexPosition(rawModRegex, buffer);
        let lastNormalPosition = this._findLastRegexPosition(normalModRegex, buffer);
        let lastPrePromptPosition = this._findLastRegexPosition(prePromptRegex, buffer);
        if (lastPrePromptPosition > lastNormalPosition && lastPrePromptPosition > lastRawPosition) {
            this._mode = MODE_PRE_PROMPT;
            if (DEBUG) {
                console.log("Pre-Prompt Detected");
            }
            this._serialInputBuffer.movePointer(lastPrePromptPosition);
            await this.serialTransmit(CHAR_CTRL_C);
            return;
        }

        if (lastRawPosition > lastNormalPosition) {
            this._mode = MODE_RAW;
            this._serialInputBuffer.movePointer(lastRawPosition);
        } else if (lastNormalPosition > lastRawPosition) {
            this._mode = MODE_NORMAL;
            this._serialInputBuffer.movePointer(lastNormalPosition);
        }

        // If no mode changes detected, we will assume normal mode with code running
        if (!this._mode) {
            if (DEBUG) {
                console.log("No mode detected. Restarting Device.");
            }
            await this.softRestart();
            await this.serialTransmit(CHAR_CTRL_C);
            await this._sleep(1000);
        }
    }

    _findLastRegexPosition(regex, str) {
        let match;
        let lastPosition = -1;

        // Reset regex.lastIndex to start from the end of the string
        regex.lastIndex = 0;
        // Using a loop to find all matches
        while ((match = regex.exec(str)) !== null) {
            lastPosition = match.index;
            // Move to the next position after the match
            regex.lastIndex = match.index + 1;
        }

        return lastPosition;
    }

    _lineIsPrompt(prompt_regex) {
        let currentLine = this._serialInputBuffer.readLastLine();
        if (!currentLine) {
            return false;
        }
        return currentLine.match(prompt_regex);
    }

    _currentLineIsNormalPrompt() {
        return this._lineIsPrompt(/>>> $/);
    }

    async _checkCodeRunning() {
        // Raw REPL responses are framed as OK, stdout, Ctrl-D, stderr,
        // Ctrl-D, and a final prompt. While receiving that frame, printable
        // output such as ">>> " must not be interpreted as a mode change.
        if (this._mode != MODE_RAW) {
            await this._detectCurrentMode();
        }
        if (DEBUG) {
            console.log("Checking if code is running in " + modes[this._mode]);
        }
        if (this._mode == MODE_RAW) {
            // In raw mode, we simply need to look for OK
            // Then we should store the results in the code output

            // The next bytes should be 1 of the following:
            // We receive OK, followed by code output, followed by Ctrl-D, followed by error output, followed by Ctrl-D
            // or we receive an error message
            // Keep a partial OK acknowledgement in the input buffer until the
            // second byte arrives. Serial receive boundaries may occur between
            // any two protocol bytes.
            if (this._checkpointCount == 0) {
                const unread = this._serialInputBuffer.get().slice(this._serialInputBuffer.getPointerPosition());
                if (unread.length < 2 || CHAR_TITLE_START.startsWith(unread)) return;
                if (unread.startsWith(CHAR_TITLE_START)) {
                    // Firmware status updates can arrive before OK or during
                    // reboot. Consume only the complete out-of-band title.
                    const end = unread.indexOf(CHAR_TITLE_END, CHAR_TITLE_START.length);
                    if (end !== -1) this._serialInputBuffer.readExactly(end + CHAR_TITLE_END.length);
                    return;
                }
            }

            let bytes = this._serialInputBuffer.getRemainingBuffer();
            this._rawByteCount += bytes.length;

            if (this._rawByteCount >= 2) {
                while (bytes.length > 0) {
                    if (this._checkpointCount == 0) {
                        if (bytes.slice(0, 2).match("OK")) {
                            this._checkpointCount++;
                            bytes = bytes.slice(2);
                        } else if (bytes.slice(0, 2).match("ra")) {
                            if (DEBUG) {
                                console.log("Unexpected bytes encountered. " + bytes);
                            }
                            return;
                        } else {
                            console.error("Unexpected output in raw mode: " + bytes);
                            return;
                        }
                    } else {
                        if (bytes.slice(0, 1).match(CHAR_CTRL_D)) {
                            this._checkpointCount++;
                            //console.log("Checkpoint Count: " + this._checkpointCount);
                        } else {
                            if (this._checkpointCount == 1) {
                                // Code Output
                                this._codeOutput += bytes.slice(0, 1);
                                //console.log("Code Output: " + bytes.slice(0,1));
                            } else if (this._checkpointCount == 2) {
                                // Error Output
                                this._errorOutput += bytes.slice(0, 1);
                                //console.log("Error: " + bytes.slice(0,1));
                            } else if (this._checkpointCount >= 3 && bytes[0] === ">") {
                                // Both output streams and the raw prompt have arrived.
                                this._pythonCodeRunning = false;
                            }
                        }

                        bytes = bytes.slice(1); // Remove the first byte
                    }
                }
            }

            return;
        }

        // In normal mode, we need to look for the prompt
        if (!!this._currentLineIsNormalPrompt()) {
            if (DEBUG) {
                console.log("REPL at Normal Mode prompt");
            }
            this._pythonCodeRunning = false;
        } else {
            console.log("Normal Prompt not detected.");
        }
    }

    _decodeError(rawError) {
        // Errors are typically 3 lines long
        let errorLines = rawError.split(this._inputLineEnding);
        let error = {
            file: null,
            line: null,
            type: null,
            message: null,
            errno: null,
        };
        if (errorLines.length > 0) {
            error.file = errorLines[1].match(/File "(.*)"/)[1];
            error.line = parseInt(errorLines[1].match(/line (\d+)/)[1]);
            error.type = errorLines[2].match(/(.+?):/)[1];
            error.message = errorLines[2].match(/: (.+)$/)[1];
            if (error.type == "OSError") {
                error.errno = parseInt(error.message.match(/\[Errno (\d+)\]/)[1]);
                error.message = error.message.replace(/\[Errno \d+\] /, '');
            }
        }
        error.raw = rawError;
        return error;
    }

    async _waitForCodeExecution(codeTimeoutMs=CODE_EXECUTION_TIMEOUT) {
        // Wait for the code to finish running, so we can capture the output
        if (DEBUG) {
            console.log("Waiting for code execution");
        }
        const deadline = codeTimeoutMs ? Date.now() + codeTimeoutMs : Infinity;
        while (this._pythonCodeRunning) {
            await this._checkCodeRunning();
            if (!this._pythonCodeRunning) break;
            const remaining = deadline - Date.now();
            if (remaining <= 0) return false;
            await this._sleep(Math.min(100, remaining));
        }
        return true;
    }

    async _waitForModeChange(mode, keySequence) {
        if (DEBUG) {
            console.log("Waiting for mode change from " + modes[this._mode] + " to " + modes[mode]);
        }
        if (this._mode === mode) return;

        // Watch only the reply to this control key. A second Ctrl+A resets raw
        // input and prints another banner, which can obscure the next OK.
        this._serialInputBuffer.movePointer(this._serialInputBuffer.get().length);
        const prompt = mode === MODE_RAW ? REGEX_PROMPT_RAW_MODE : REGEX_PROMPT_NORMAL_MODE;
        const deadline = Date.now() + MODE_CHANGE_TIMEOUT;
        const timeoutError = new Error("Timed out waiting for the " + modes[mode].toLowerCase() + " REPL prompt.");
        let timer;
        try {
            const writeTimeout = new Promise((_, reject) => {
                timer = setTimeout(() => reject(timeoutError), MODE_CHANGE_TIMEOUT);
            });
            await Promise.race([this.serialTransmit(keySequence), writeTimeout]);
            while (!this._serialInputBuffer.readUntil(prompt)) {
                const remaining = deadline - Date.now();
                if (remaining <= 0) throw timeoutError;
                await this._sleep(Math.min(PROMPT_CHECK_INTERVAL, remaining));
            }
            this._mode = mode;
        } catch (error) {
            this._mode = null;
            throw error;
        } finally {
            clearTimeout(timer);
        }
    }

    // Raw mode allows code execution without echoing back to the terminal
    async _enterRawMode() {
        if (this._mode == MODE_RAW) {
            if (DEBUG) {
                console.log("Already in Raw Mode");
            }
            await this._exitRawMode({interrupt: true});
        }
        await this._waitForModeChange(MODE_RAW, CHAR_CTRL_A);
    }

    async _exitRawMode({interrupt = false} = {}) {
        if (this._rawExitPromise) return this._rawExitPromise;
        if (this._mode != MODE_RAW) {
            return;
        }

        this._timedOutRawCommand = false;
        this._rawExitPromise = Promise.resolve().then(() => this._returnToNormalMode(interrupt));
        try {
            await this._rawExitPromise;
        } finally {
            this._rawExitPromise = null;
        }
    }

    async _returnToNormalMode(interrupt) {
        if (interrupt) {
            const wasRunning = this._pythonCodeRunning;
            if (wasRunning) await this._checkCodeRunning();
            if (!wasRunning || this._pythonCodeRunning) await this.serialTransmit(CHAR_CTRL_C);
            if (this._pythonCodeRunning) {
                // Ctrl+B is a prompt command. Give Ctrl+C time to finish the
                // previous raw response before trying to change modes.
                await this._waitForCodeExecution(CODE_INTERRUPT_TIMEOUT);
            }
        }

        // Wait for >>> to be displayed
        await this._waitForModeChange(MODE_NORMAL, CHAR_CTRL_B);
        this._pythonCodeRunning = false;
    }

    async _checkTimedOutRawCommand() {
        if (!this._timedOutRawCommand || this._mode !== MODE_RAW) return;

        await this._checkCodeRunning();
        if (this._timedOutRawCommand && !this._pythonCodeRunning) {
            // Serial input must keep flowing while the friendly prompt is pending.
            this._exitRawMode().catch(error => console.warn("Could not exit raw REPL after timeout:", error));
        }
    }

    async _processQueuedTokens() {
        if (this._processing) {
            return;
        }
        this._processing = true;
        while (this._tokenQueue.length) {
            await this._processToken(this._tokenQueue.shift());
        }
        this._processing = false;
        await this._checkTimedOutRawCommand();
    }

    // Handle Title setting and add to the serial input buffer
    async _processToken(token) {
        if (token == CHAR_TITLE_START) {
            this._titleMode = true;
            this._setTitle("");
        } else if (token == CHAR_TITLE_END) {
            this._titleMode = false;
        } else if (this._titleMode) {
            this._setTitle(token, true);

            // Fix duplicate Title charactes
            let snakeIndex = this.title.indexOf(CHAR_SNAKE);
            if (snakeIndex > -1) {
                this._setTitle(this.title.slice(snakeIndex));
            }
        }

        this._serialInputBuffer.append(token);
        this._writeToTerminal(token);
    }

    //// External Functions ////

    _setTitle(title, append=false) {
        if (append) {
            title = this.title + title;
        }

        this.title = title;

        this.setTitle(title, append);
    }

    async _serialTransmit(msg) {
        if (!this.serialTransmit) {
            console.error("Default serial transmit function called. Message: " + msg);
            throw new Error("REPL serialTransmit must be connected to an external transmit function");
        } else {
            console.log("Transmitting: " + msg);
            return await this.serialTransmit(msg);
        }
    }

    //// Public Functions ////

    async onSerialReceive(e) {
        // We tokenize the serial data to handle special character sequences (currently titles only)
        // We don't want to modify e.data, so we make a copy of it
        let data = e.data;

        // Prepend a partial token if it exists
        this._clearPartialTokenTimeout();
        if (this._partialToken) {
            data = this._partialToken + data;
            this._partialToken = "";
        }

        // Retain only an incomplete delimiter suffix. Process any ordinary
        // output before it immediately so a partial title token cannot make
        // unrelated output appear truncated.
        const partialToken = this._getPartialTokenSuffix(data);
        if (partialToken) {
            this._partialToken = partialToken;
            data = data.slice(0, -partialToken.length);
            this._schedulePartialTokenFlush();
        }

        // Tokenize the complete data and send it to the parent
        let tokens = this._tokenize(data);

        // Send only full tokens to the token queue
        for (let token of tokens) {
            this._tokenQueue.push(token);
        }

        // Process the queued tokens
        await this._processQueuedTokens();
    }

    // Allows for supplied python code to be run on the device via the REPL in normal mode
    async runCode(code, codeTimeoutMs=CODE_EXECUTION_TIMEOUT, showOutput=false) {
        this.terminalOutput = DEBUG || showOutput;
        try {
            await this.getToPrompt();
            return await this.execRawMode(code + LINE_ENDING_LF, codeTimeoutMs);
        } finally {
            this.terminalOutput = true;
        }
    }

    async softRestart() {
        // Ctrl+D reloads code.py only at the friendly REPL prompt.
        await this._exitRawMode({interrupt: true});
        await this.serialTransmit(CHAR_CTRL_D);
    }

    async interruptCode() {
        if (this._mode === MODE_RAW || this._rawExitPromise) {
            return this._exitRawMode({interrupt: true});
        }
        if (DEBUG) {
            console.log("Interrupting code");
        }
        this._pythonCodeRunning = true;
        // Wait for code to be interrupted
        try {
            await this._timeout(
                async () => {
                    while (this._pythonCodeRunning) {
                        await this.serialTransmit(CHAR_CTRL_C);
                        await this._checkCodeRunning();
                        await this._sleep(200);
                    }
                }, CODE_INTERRUPT_TIMEOUT
            );
        } catch (error) {
            console.log("Awaiting code interruption timed out. Restarting device.");
            // Can't determine the state, so restart device
            await this.softRestart();
            await this.serialTransmit(CHAR_CTRL_C);
            return false;
        }

    }

    async waitForPrompt() {
        this._pythonCodeRunning = true;

        // Wait for a prompt
        try {
            await this._timeout(
                async () => {
                    while (this._pythonCodeRunning) {
                        await this.getToPrompt();
                        await this._sleep(100);
                    }
                }, this.promptTimeout
            );
        } catch (error) {
            console.error("Awaiting prompt timed out.");
            return false;
        }
        return true;
    }

    async getToPrompt() {
        // Attempt to figure out the current mode and change it if needed
        while (!this._mode) {
            await this._detectCurrentMode();
        }

        // these will exit Raw Paste Mode or Raw mode if needed, otherwise they do nothing
        await this._exitRawMode({interrupt: true});

        // We use GetToPrompt to ensure we are at a known place before running code
        // This will get from Paste Mode or Running App to Normal Prompt
        await this.interruptCode();
    }

    async execRawMode(code, codeTimeoutMs=CODE_EXECUTION_TIMEOUT) {
        await this._enterRawMode();
        await this.serialTransmit(code);
        this._checkpointCount = 0;
        this._rawByteCount = 0;
        this._pythonCodeRunning = true;
        this._codeOutput = '';
        this._errorOutput = '';
        try {
            await this.serialTransmit(CHAR_CTRL_D);
            if (!await this._waitForCodeExecution(codeTimeoutMs)) {
                // The command may still be running or it may have rebooted
                // the device. Wait for a complete raw response before sending Ctrl+B.
                const output = this._codeOutput;
                this._timedOutRawCommand = true;
                await this._checkTimedOutRawCommand();
                console.warn("Stopped waiting for raw REPL output.");
                return output;
            }
        } catch (error) {
            this._pythonCodeRunning = false;
            throw error;
        }
        await this._exitRawMode();
        return this._codeOutput;
    }

    // Best-effort request to make CIRCUITPY writable from the REPL by taking
    // its USB mass-storage drive offline. The underlying CircuitPython API is
    // intentionally named "unsafe" because host writes in progress can corrupt
    // the filesystem. Callers are responsible for deciding when it is safe to
    // use and for restoring the drive when finished.
    async tryDisableUsbDrive() {
        const code = `
try:
    import storage
    if hasattr(storage, "unsafe_disable_usb_drive"):
        storage.unsafe_disable_usb_drive()
        _disabled = True
    else:
        _disabled = False
except Exception:
    _disabled = False
print("USB_DRIVE_DISABLED", _disabled)
`;
        const output = await this.runCode(code);
        return /USB_DRIVE_DISABLED\s+True/.test(output || "");
    }

    // Reverse a successful tryDisableUsbDrive() call. Returns false when the
    // firmware does not support changing USB mass storage after startup or the
    // operation otherwise fails.
    async enableUsbDrive() {
        const code = `
try:
    import storage
    storage.enable_usb_drive()
    _enabled = True
except Exception:
    _enabled = False
print("USB_DRIVE_ENABLED", _enabled)
`;
        const output = await this.runCode(code);
        return /USB_DRIVE_ENABLED\s+True/.test(output || "");
    }

    // Snapshot of the board's runtime state in a single round trip.
    // Returns { readOnly, usbConnected }. Each field is null when the
    // underlying CircuitPython attribute isn't available or the probe failed.
    async getRuntimeStatus() {
        const code = `
try:
    import storage
    _ro = storage.getmount("/").readonly
except Exception:
    _ro = None
try:
    import supervisor
    _usb = supervisor.runtime.usb_connected
except Exception:
    _usb = None
print("RUNTIME_STATUS", _ro, _usb)
`;
        const output = await this.runCode(code);
        const match = (output || "").match(/RUNTIME_STATUS\s+(\S+)\s+(\S+)/);
        if (!match) {
            return { readOnly: null, usbConnected: null };
        }
        return {
            readOnly: this._parsePyBoolOrNone(match[1]),
            usbConnected: this._parsePyBoolOrNone(match[2]),
        };
    }

    // Best-effort classification of why the filesystem is read-only:
    //   "not-readonly" - filesystem is writable
    //   "usb-claim"    - host has CIRCUITPY mounted via USB MSC
    //   "boot-py"      - read-only without USB; boot.py likely didn't remount
    //   "hardware"     - read-only with no detectable software cause
    //   "unknown"      - probe couldn't determine the readonly state
    async getReadOnlyReason() {
        const { readOnly, usbConnected } = await this.getRuntimeStatus();
        if (readOnly === false) return "not-readonly";
        if (readOnly === null) return "unknown";
        if (usbConnected === true) return "usb-claim";
        if (usbConnected === false) return "boot-py";
        return "hardware";
    }

    _parsePyBoolOrNone(token) {
        if (token === "True") return true;
        if (token === "False") return false;
        return null;
    }

    getCodeOutput() {
        return this._codeOutput;
    }

    getErrorOutput(raw = false) {
        if (raw) {
            return this._errorOutput;
        }
        if (!this._errorOutput) {
            return null;
        }

        return this._decodeError(this._errorOutput);
    }

    getVersion() {
        return this._parseTitleInfo(/\| REPL \| (.*)$/);
    }

    getIpAddress() {
        return this._parseTitleInfo(/((?:\d{1,3}\.){3}\d{1,3})/);
    }

    setLineEnding(lineEnding) {
        if (lineEnding != LINE_ENDING_CRLF && lineEnding != LINE_ENDING_LF) {
            throw new Error("Line ending expected to be either be LINE_ENDING_CRLF or LINE_ENDING_LF")
        }

        this._outputLineEnding = lineEnding;
    }
}
