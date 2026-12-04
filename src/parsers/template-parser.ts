import { LexiconError } from '../errors';
import { DEFAULT_USER_INPUT_TIMEOUT_MESSAGE } from '../models/user-input';
import { isEscaped } from './template-syntax';

export type TemplateTerm =
  | { type: 'api'; action: string; parameters: Record<string, string> }
  | { type: 'logic'; operation: 'or' | 'and' | 'in' | 'notin' | '等于' | '不等于'; values: string[] }
  | { type: 'logicNot'; value: string }
  | { type: 'logicConstant'; value: boolean }
  | { type: 'sleep'; milliseconds: number }
  | { type: 'loopControl'; control: 'break' | 'continue' }
  | { type: 'requestInput'; prompt: string; timeoutSeconds?: number; timeoutMessage: string }
  | { type: 'event'; path: string[] }
  | { type: 'messageValue'; segmentType: string; path: string[] }
  | { type: 'messageBuild'; segmentType: string; content: string }
  | { type: 'jsonValue'; variableName: string; path: string[] }
  | { type: 'fileOpen'; fileName: string; mode: string }
  | {
      type: 'request';
      method: string;
      url: string;
      parameters?: string;
      headers?: string;
      result: 'text' | 'json';
      timeoutSeconds: number;
    }
  | { type: 'lexicon'; name: string }
  | { type: 'executionStop' }
  | { type: 'senderRole'; role: 'owner' | 'admin' }
  | { type: 'setVariable'; name: string; value: string }
  | { type: 'getVariable'; name: string }
  | { type: 'random'; kind: 'int' | 'range'; min: number; max: number }
  | { type: 'random'; kind: 'float' }
  | { type: 'random'; kind: 'bool'; probability?: number };

export interface TermLocation {
  start: number;
  end: number;
  content: string;
}

export function findInnermostTerm(input: string): TermLocation | undefined {
  const openings: number[] = [];

  for (let index = 0; index < input.length; index += 1) {
    if (isEscaped(input, index)) {
      continue;
    }
    if (input[index] === '[') {
      openings.push(index);
      continue;
    }
    if (input[index] !== ']') {
      continue;
    }

    const start = openings.pop();
    if (start === undefined) {
      throw new LexiconError('词条存在未配对的右方括号。');
    }
    // 逻辑.not 的参数需要整体渲染：内层闭合时，若紧邻外层是逻辑.not.[...]，整体返回外层。
    const parentStart = openings[openings.length - 1];
    if (
      parentStart !== undefined &&
      input.slice(parentStart + 1, parentStart + 1 + '逻辑.not.['.length) === '逻辑.not.[' &&
      input[index + 1] === ']'
    ) {
      openings.pop();
      return {
        start: parentStart,
        end: index + 1,
        content: input.slice(parentStart + 1, index + 1),
      };
    }
    return {
      start,
      end: index,
      content: input.slice(start + 1, index),
    };
  }

  if (openings.length > 0) {
    throw new LexiconError('词条存在未闭合的左方括号。');
  }
  return undefined;
}

export function isInsideTerm(input: string, position: number, prefixes: readonly string[]): boolean {
  const openings: number[] = [];

  for (let index = 0; index < input.length; index += 1) {
    if (isEscaped(input, index)) {
      continue;
    }
    if (input[index] === '[') {
      openings.push(index);
      continue;
    }
    if (input[index] !== ']') {
      continue;
    }

    const start = openings.pop();
    if (start === undefined || start >= position || position >= index) {
      continue;
    }
    const content = input.slice(start + 1, index);
    if (prefixes.some((prefix) => content.startsWith(prefix))) {
      return true;
    }
  }

  return false;
}

export function isInsideLogicOrTerm(input: string, position: number): boolean {
  return isInsideTerm(input, position, ['逻辑.or.']);
}

export function parseTemplateTerm(content: string): TemplateTerm {
  const parts = splitEscaped(content, '.');
  const namespace = parts.shift();

  if (namespace === '变量') {
    return parseVariableTerm(parts);
  }

  const unescapedParts = parts.map(unescapePart);

  if (namespace === '词库') {
    if (unescapedParts.length === 1 && unescapedParts[0] === '拒绝执行') {
      return { type: 'executionStop' };
    }
    if (unescapedParts.length === 1 && unescapedParts[0] === '群主') {
      return { type: 'senderRole', role: 'owner' };
    }
    if (unescapedParts.length === 1 && unescapedParts[0] === '管理员') {
      return { type: 'senderRole', role: 'admin' };
    }
    if (unescapedParts.length !== 1 || !unescapedParts[0]) {
      throw new LexiconError('词库词条格式应为 [词库.<词库名>]。');
    }
    return { type: 'lexicon', name: unescapedParts[0] };
  }

  if (namespace === 'api') {
    const action = unescapedParts.shift();
    if (!action) {
      throw new LexiconError('API 词条缺少动作名称。');
    }

    const parameters: Record<string, string> = {};
    for (const part of unescapedParts) {
      const [key, value] = splitParameter(part);
      if (key in parameters) {
        throw new LexiconError(`API 参数“${key}”重复。`);
      }
      parameters[key] = value;
    }
    return { type: 'api', action, parameters };
  }

  if (namespace === '逻辑') {
    const operation = unescapedParts.shift();
    if (operation === '请求用户输入') {
      return parseRequestInputTerm(unescapedParts);
    }
    if (operation === '休眠') {
      return parseSleepTerm(unescapedParts);
    }
    if (operation === 'not') {
      parts.shift();
      const value = parts.join('.');
      if (!value) {
        throw new LexiconError('逻辑.not 词条格式应为 [逻辑.not.<值>]。');
      }
      return { type: 'logicNot', value };
    }
    if (operation === '真' || operation === '假') {
      if (unescapedParts.length !== 0) {
        throw new LexiconError(`逻辑.${operation} 词条格式应为 [逻辑.${operation}]。`);
      }
      return { type: 'logicConstant', value: operation === '真' };
    }
    if (operation === '等于' || operation === '不等于') {
      if (unescapedParts.length !== 2) {
        throw new LexiconError(`逻辑.${operation}词条格式应为 [逻辑.${operation}.<参数1>.<参数2>]。`);
      }
      return { type: 'logic', operation, values: unescapedParts };
    }
    if (
      (operation !== 'or' && operation !== 'and' && operation !== 'in' && operation !== 'notin') ||
      unescapedParts.length < 2
    ) {
      throw new LexiconError(
        '逻辑词条格式应为 [逻辑.<or|and|in|notin>.<参数1>.<参数2>...]、[逻辑.<等于|不等于>.<参数1>.<参数2>]、[逻辑.not.<值>] 或 [逻辑.请求用户输入.<提示消息>.<超时时间=秒>.<超时提示=文本>]。',
      );
    }
    return { type: 'logic', operation, values: unescapedParts };
  }

  if (namespace === '循环') {
    if (unescapedParts.length !== 1) {
      throw new LexiconError('循环控制词条格式应为 [循环.退出] 或 [循环.跳过]。');
    }
    if (unescapedParts[0] === '退出') {
      return { type: 'loopControl', control: 'break' };
    }
    if (unescapedParts[0] === '跳过') {
      return { type: 'loopControl', control: 'continue' };
    }
    throw new LexiconError(`不支持的循环控制操作：${unescapedParts[0] || '空'}。`);
  }

  if (namespace === 'event') {
    if (unescapedParts.length === 0 || unescapedParts.some((part) => !part)) {
      throw new LexiconError('事件词条格式应为 [event.<事件名或字段路径>]。');
    }
    return { type: 'event', path: unescapedParts };
  }

  if (namespace === '消息') {
    return parseMessageTerm(unescapedParts);
  }

  if (namespace === 'json') {
    return parseJsonTerm(unescapedParts);
  }

  if (namespace === '随机') {
    return parseRandomTerm(unescapedParts);
  }

  if (namespace === '文件') {
    return parseFileTerm(unescapedParts);
  }

  if (namespace === '请求') {
    return parseRequestTerm(unescapedParts);
  }

  throw new LexiconError(`不支持的词条命名空间：${namespace || '空'}。`);
}

function parseSleepTerm(parts: string[]): TemplateTerm {
  if (parts.length === 0 || parts.some((part) => !part)) {
    throw new LexiconError('休眠词条格式应为 [逻辑.休眠.<秒数>]。');
  }
  const rawSeconds = parts.join('.');
  if (!/^\d+(?:\.\d+)?$/u.test(rawSeconds)) {
    throw new LexiconError('休眠时间必须是有效的正数秒数，且不能超过定时器上限。');
  }
  const seconds = Number(rawSeconds);
  const milliseconds = Math.round(seconds * 1000);
  if (
    !Number.isFinite(seconds) ||
    !Number.isSafeInteger(milliseconds) ||
    seconds <= 0 ||
    milliseconds <= 0 ||
    milliseconds > 2_147_483_647
  ) {
    throw new LexiconError('休眠时间必须是有效的正数秒数，且不能超过定时器上限。');
  }
  return { type: 'sleep', milliseconds };
}

function parseRequestInputTerm(parts: string[]): TemplateTerm {
  const promptParts = [...parts];
  let timeoutSeconds: number | undefined;
  let timeoutMessage = DEFAULT_USER_INPUT_TIMEOUT_MESSAGE;
  let hasTimeoutMessage = false;

  while (promptParts.length > 0) {
    const part = promptParts[promptParts.length - 1];
    if (part.startsWith('超时时间=')) {
      if (timeoutSeconds !== undefined) {
        throw new LexiconError('请求用户输入词条不能重复设置超时时间。');
      }
      const value = part.slice('超时时间='.length).trim();
      const seconds = Number(value);
      const timeoutMs = Math.round(seconds * 1000);
      if (
        !Number.isFinite(seconds) ||
        !Number.isSafeInteger(timeoutMs) ||
        timeoutMs <= 0 ||
        timeoutMs > 2_147_483_647
      ) {
        throw new LexiconError('请求用户输入的超时时间必须是有效的正数秒数。');
      }
      timeoutSeconds = seconds;
      promptParts.pop();
      continue;
    }
    if (part.startsWith('超时提示=')) {
      if (hasTimeoutMessage) {
        throw new LexiconError('请求用户输入词条不能重复设置超时提示。');
      }
      timeoutMessage = part.slice('超时提示='.length);
      if (!timeoutMessage.trim()) {
        throw new LexiconError('请求用户输入的超时提示不能为空。');
      }
      hasTimeoutMessage = true;
      promptParts.pop();
      continue;
    }
    break;
  }

  const prompt = promptParts.join('.');
  if (!prompt.trim()) {
    throw new LexiconError('请求用户输入词条格式应为 [逻辑.请求用户输入.<提示消息>.<超时时间=秒>.<超时提示=文本>]。');
  }
  return { type: 'requestInput', prompt, timeoutSeconds, timeoutMessage };
}

function parseMessageTerm(parts: string[]): TemplateTerm {
  const operation = parts.shift();

  if (operation === '读取') {
    const segmentType = parts.shift();
    if (!segmentType || parts.length === 0 || parts.some((part) => !part)) {
      throw new LexiconError('消息读取词条格式应为 [消息.读取.<消息段类型>.<字段路径>]。');
    }
    return { type: 'messageValue', segmentType, path: parts };
  }

  if (operation === '构建') {
    const segmentType = parts.shift();
    if (!segmentType || parts.length !== 1) {
      throw new LexiconError('消息构建词条格式应为 [消息.构建.<消息段类型>.<内容>]。');
    }
    return { type: 'messageBuild', segmentType, content: parts[0] };
  }

  throw new LexiconError(`不支持的消息操作：${operation || '空'}。`);
}

function parseJsonTerm(parts: string[]): TemplateTerm {
  const operation = parts.shift();
  if (operation !== '取值') {
    throw new LexiconError(`不支持的 JSON 操作：${operation || '空'}。`);
  }

  const variableName = parts.shift();
  if (!variableName || parts.length === 0 || parts.some((part) => !part)) {
    throw new LexiconError('JSON 取值词条格式应为 [json.取值.<变量名>.<字段路径>]。');
  }
  return { type: 'jsonValue', variableName: validateVariableName(variableName), path: parts };
}

function parseRandomTerm(parts: string[]): TemplateTerm {
  const kind = parts.shift();
  if (kind === 'float') {
    if (parts.length !== 0) {
      throw new LexiconError('随机.float 词条格式应为 [随机.float]。');
    }
    return { type: 'random', kind: 'float' };
  }
  if (kind === 'bool') {
    if (parts.length === 0) {
      return { type: 'random', kind: 'bool' };
    }
    if (parts.some((part) => !part)) {
      throw new LexiconError('随机.bool 词条格式应为 [随机.bool] 或 [随机.bool.<概率>]。');
    }
    const probability = parseRandomProbability(parts.join('.'));
    return { type: 'random', kind: 'bool', probability };
  }
  if (kind !== 'int' && kind !== 'range') {
    throw new LexiconError('随机词条类型必须是 int、range、bool 或 float。');
  }
  if (parts.length !== 2 || parts.some((part) => !part)) {
    throw new LexiconError(`随机.${kind}词条格式应为 [随机.${kind}.<最小值>.<最大值>]。`);
  }

  const min = parseRandomInteger(parts[0], '最小值');
  const max = parseRandomInteger(parts[1], '最大值');
  if (kind === 'int' && max <= min) {
    throw new LexiconError('随机.int 的最大值必须大于最小值。');
  }
  if (kind === 'range' && max < min) {
    throw new LexiconError('随机.range 的最大值不能小于最小值。');
  }
  return { type: 'random', kind, min, max };
}

function parseRandomProbability(value: string): number {
  const probability = Number(value);
  if (!Number.isFinite(probability) || probability < 0 || probability > 1) {
    throw new LexiconError('随机.bool 的概率必须是 0 到 1 之间的数字。');
  }
  return probability;
}

function parseRandomInteger(value: string, label: string): number {
  if (!/^-?\d+$/u.test(value)) {
    throw new LexiconError(`随机${label}必须是安全整数。`);
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number)) {
    throw new LexiconError(`随机${label}必须是安全整数。`);
  }
  return number;
}

function parseFileTerm(parts: string[]): TemplateTerm {
  if (parts.length !== 3 || parts[0] !== '打开' || !parts[1] || !parts[2]) {
    throw new LexiconError('文件打开词条格式应为 [文件.打开.<文件名>.<操作方式>]。');
  }
  return { type: 'fileOpen', fileName: parts[1], mode: parts[2] };
}

const REQUEST_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const REQUEST_ARGUMENTS = new Set(['参数', '请求头', 'result', '超时时间']);

function parseRequestTerm(parts: string[]): TemplateTerm {
  const method = parts.shift()?.toUpperCase();
  if (!method || !REQUEST_METHODS.has(method)) {
    throw new LexiconError(
      '请求词条格式应为 [请求.<GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS>.url.<参数=JSON>.<请求头=JSON>.<超时时间=秒>]。',
    );
  }
  if (parts.shift() !== 'url') {
    throw new LexiconError(
      '请求词条格式应为 [请求.<GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS>.url.<参数=JSON>.<请求头=JSON>.<超时时间=秒>]。',
    );
  }

  const urlParts: string[] = [];
  const argumentsMap = new Map<string, string>();
  while (parts.length > 0) {
    const part = parts.shift() as string;
    const separator = part.indexOf('=');
    const name = separator < 0 ? part : part.slice(0, separator);
    if (!REQUEST_ARGUMENTS.has(name)) {
      if (argumentsMap.size > 0) {
        throw new LexiconError(`请求词条参数“${part}”格式错误。`);
      }
      urlParts.push(part);
      continue;
    }
    if (separator < 0) {
      throw new LexiconError(`请求词条参数“${name}”应使用 ${name}=值 格式。`);
    }
    if (argumentsMap.has(name)) {
      throw new LexiconError(`请求词条参数“${name}”重复。`);
    }
    let value = part.slice(separator + 1);
    while (parts.length > 0) {
      const next = parts[0];
      const nextName = next.slice(0, next.indexOf('='));
      if (next.indexOf('=') >= 0 && REQUEST_ARGUMENTS.has(nextName)) {
        break;
      }
      value += `.${parts.shift()}`;
    }
    argumentsMap.set(name, value);
  }

  const url = urlParts.join('.');
  if (!url) {
    throw new LexiconError('请求词条缺少 URL。');
  }
  const timeoutValue = argumentsMap.get('超时时间');
  const timeoutSeconds = timeoutValue === undefined ? 10 : Number(timeoutValue);
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0 || timeoutSeconds > 300) {
    throw new LexiconError('请求超时时间必须是 0 到 300 秒之间的正数。');
  }
  const result = argumentsMap.get('result') ?? 'text';
  if (result !== 'text' && result !== 'json') {
    throw new LexiconError('请求 result 只能是 text 或 json。');
  }
  return {
    type: 'request',
    method,
    url,
    parameters: argumentsMap.get('参数'),
    headers: argumentsMap.get('请求头'),
    result,
    timeoutSeconds,
  };
}

function parseVariableTerm(parts: string[]): TemplateTerm {
  const operation = unescapePart(parts.shift() ?? '');
  if (operation === '读取') {
    if (parts.length !== 1) {
      throw new LexiconError('变量读取词条格式应为 [变量.读取.变量名]。');
    }
    return { type: 'getVariable', name: validateVariableName(parts[0]) };
  }

  if (operation === '创建') {
    if (parts.length !== 1) {
      throw new LexiconError('变量创建词条格式应为 [变量.创建.变量名] 或 [变量.创建.变量名=变量值]。');
    }
    const valueParts = splitEscaped(parts[0], '=');
    return {
      type: 'setVariable',
      name: validateVariableName(valueParts[0]),
      value: valueParts.slice(1).join('='),
    };
  }

  throw new LexiconError(`不支持的变量操作：${operation || '空'}。`);
}

export function unescapeTemplateText(input: string): string {
  return input.replace(/\\([\\[\].=])/g, '$1');
}

export function escapeTemplateText(input: string): string {
  return input.replace(/([\\[\].=])/g, '\\$1');
}

function splitParameter(input: string): [string, string] {
  for (let index = 0; index < input.length; index += 1) {
    if (input[index] === '=' && !isEscaped(input, index)) {
      const key = unescapePart(input.slice(0, index)).trim();
      const value = unescapePart(input.slice(index + 1));
      if (!key) {
        break;
      }
      return [key, value];
    }
  }
  throw new LexiconError(`API 参数“${input}”应使用 参数名=参数值 格式。`);
}

function splitEscaped(input: string, delimiter: string): string[] {
  const result: string[] = [];
  let current = '';

  for (let index = 0; index < input.length; index += 1) {
    const character = input[index];
    if (character === delimiter && !isEscaped(input, index)) {
      result.push(current);
      current = '';
      continue;
    }
    current += character;
  }
  result.push(current);
  return result;
}

function unescapePart(input: string): string {
  return unescapeTemplateText(input);
}

function validateVariableName(name: string): string {
  const normalizedName = unescapeTemplateText(name).trim();
  if (!normalizedName || /[\s[\]\\=]/.test(normalizedName)) {
    throw new LexiconError('变量名不能为空，且不能包含空白、方括号、反斜杠或等号。');
  }
  return normalizedName;
}
