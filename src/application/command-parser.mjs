import {spawn} from 'node:child_process';
import path from 'node:path';
import {HarnessError} from '../infrastructure/config.mjs';
import {parseCommand} from './commands.mjs';

const {TEAMHARNESS_COMMAND_PARSER: mode = 'js', TEAMHARNESS_COMMAND_PARSER_BIN: executable} = process.env;
const MAX_PENDING = 32;
const MAX_INPUT_UNITS = 1024 * 1024;
const MAX_FRAME = 16 * 1024 * 1024;
const TIMEOUT_MS = 5000;
const fields = new Map([
  ['help', []], ['list_agent', []], ['stop', []],
  ['add_agent', ['agents']], ['remove_agent', ['agents']],
  ['satisfy_task', ['taskId', 'evidence']],
  ['new_task', ['agents', 'title', 'goal', 'acceptance']],
  ['event', ['agents', 'taskId', 'title', 'spec']],
]);
let worker;

function failure(message) {
  return new HarnessError('command_parser', message);
}

function exactKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function fromUnits(units) {
  if (!Array.isArray(units) || !units.every(unit => Number.isInteger(unit) && unit >= 0 && unit <= 0xffff)) {
    throw failure('Rust 命令解析器返回无效 UTF-16');
  }
  let text = '';
  for (let offset = 0; offset < units.length; offset += 8192) {
    text += String.fromCharCode(...units.slice(offset, offset + 8192));
  }
  return text;
}

function decode(line, input) {
  const frame = JSON.parse(line);
  if (frame?.ok === false && exactKeys(frame, ['ok', 'error']) && exactKeys(frame.error, ['code', 'message']) &&
      frame.error.code === 'command' && typeof frame.error.message === 'string') {
    return new HarnessError('command', frame.error.message);
  }
  const value = frame?.value;
  const expected = fields.get(value?.name);
  if (frame?.ok !== true || !exactKeys(frame, ['ok', 'value']) || !expected ||
      !exactKeys(value, ['name', 'raw', ...expected])) throw failure('Rust 命令解析器返回无效结果');
  const parsed = {name: value.name, raw: fromUnits(value.raw)};
  if (parsed.raw !== input.trim()) throw failure('Rust 命令解析器响应与请求不符');
  for (const key of expected) {
    if (key === 'agents') {
      if (!Array.isArray(value.agents) || !value.agents.every(agent =>
        typeof agent === 'string' && /^[A-Za-z0-9_\-\u4e00-\u9fa5]{1,32}$/.test(agent))) {
        throw failure('Rust 命令解析器返回无效成员');
      }
      parsed.agents = value.agents;
    } else if (key === 'taskId') {
      if (!(typeof value.taskId === 'string' && /^T-[0-9]{4,}$/.test(value.taskId)) &&
          !(value.name === 'event' && value.taskId === null)) {
        throw failure('Rust 命令解析器返回无效任务 ID');
      }
      parsed.taskId = value.taskId;
    } else {
      parsed[key] = fromUnits(value[key]);
    }
  }
  return parsed;
}

class RustCommandWorker {
  constructor(binary) {
    this.pending = [];
    this.buffer = '';
    this.failed = false;
    this.child = spawn(binary, [], {env: {}, stdio: ['pipe', 'pipe', 'ignore']});
    const lost = () => this.fail('Rust 命令解析器不可用或已退出');
    this.child.once('error', lost);
    this.child.once('exit', lost);
    this.child.stdin.on('error', lost);
    this.child.stdout.on('error', lost);
    this.child.stdout.once('end', lost);
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', chunk => this.receive(chunk));
  }

  refs(active) {
    const method = active ? 'ref' : 'unref';
    this.child[method]();
    this.child.stdin[method]();
    this.child.stdout[method]();
  }

  fail(message) {
    if (this.failed) return;
    this.failed = true;
    this.buffer = '';
    for (const entry of this.pending.splice(0)) {
      clearTimeout(entry.timer);
      entry.reject(failure(message));
    }
    this.child.stdin.destroy();
    this.child.stdout.destroy();
    this.child.kill('SIGKILL');
    this.child.unref();
  }

  receive(chunk) {
    if (this.failed) return;
    this.buffer += chunk;
    let newline;
    while ((newline = this.buffer.indexOf('\n')) !== -1) {
      const entry = this.pending[0];
      if (!entry || newline > MAX_FRAME) return this.fail('Rust 命令解析器输出帧无效');
      let result;
      try {
        result = decode(this.buffer.slice(0, newline), entry.input);
      } catch {
        return this.fail('Rust 命令解析器协议错误');
      }
      this.buffer = this.buffer.slice(newline + 1);
      this.pending.shift();
      clearTimeout(entry.timer);
      if (result instanceof HarnessError) entry.reject(result);
      else entry.resolve(result);
    }
    if (this.buffer.length > MAX_FRAME) return this.fail('Rust 命令解析器输出帧过大');
    if (!this.pending.length) {
      if (this.buffer) return this.fail('Rust 命令解析器发送未请求数据');
      this.refs(false);
    }
  }

  parse(input) {
    if (this.failed) throw failure('Rust 命令解析器已失效，本进程未回退到 JS');
    if (this.pending.length >= MAX_PENDING) throw failure('Rust 命令解析器队列已满');
    const units = Array.from({length: input.length}, (_, offset) => input.charCodeAt(offset));
    return new Promise((resolve, reject) => {
      this.refs(true);
      const timer = setTimeout(() => this.fail('Rust 命令解析器超时'), TIMEOUT_MS);
      this.pending.push({input, resolve, reject, timer});
      this.child.stdin.write(`${JSON.stringify(units)}\n`);
    });
  }
}

export function parseConfiguredCommand(text) {
  if (mode === 'js') return parseCommand(text);
  if (mode !== 'rust' || !executable || !path.isAbsolute(executable)) {
    throw failure('命令解析器配置无效：Rust 需要显式绝对可执行文件路径');
  }
  if (typeof text !== 'string' || text.length > MAX_INPUT_UNITS) throw failure('Rust 命令解析器输入超限或不是字符串');
  worker ??= new RustCommandWorker(executable);
  return worker.parse(text);
}
