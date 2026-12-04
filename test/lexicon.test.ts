import { type EventMap, Logger, type MilkyClient, type Session } from '@fraqjs/fraq';
import { RandomService } from '@fraqjs/plugin-random';

import { ApiActionRegistry } from '../src/actions/api-action-registry';
import { LexiconController } from '../src/core/lexicon-controller';
import { MilkyEventController } from '../src/core/milky-event-controller';
import { LexiconRepository } from '../src/data/lexicon-repository';
import { MILKY_API_ENDPOINTS } from '../src/data/milky-api-definitions';
import { createEventContext } from '../src/data/milky-event-context';
import { MILKY_EVENT_NAMES } from '../src/data/milky-event-definitions';
import type { MessageContext } from '../src/models/lexicon';
import { DEFAULT_USER_INPUT_TIMEOUT_MESSAGE, DEFAULT_USER_INPUT_TIMEOUT_MS } from '../src/models/user-input';
import { resolveCommandText } from '../src/parsers/command-prefix-parser';
import { findConditionalBlock, parseConditionalBlock } from '../src/parsers/conditional-template-parser';
import { findCountedLoopBlock } from '../src/parsers/counted-loop-parser';
import { parseManagementCommand } from '../src/parsers/management-command-parser';
import { findInnermostTerm, parseTemplateTerm } from '../src/parsers/template-parser';
import { FileService } from '../src/services/file-service';
import { LexiconService } from '../src/services/lexicon-service';
import { LogicService } from '../src/services/logic-service';
import { MilkyApiService } from '../src/services/milky-api-service';
import { PermissionService } from '../src/services/permission-service';
import { RequestService } from '../src/services/request-service';
import { TemplateService } from '../src/services/template-service';
import { UserInputService } from '../src/services/user-input-service';

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const groupMessageEvent = {
  event_type: 'message_receive',
  time: 1_700_000_000,
  self_id: 30003,
  data: {
    message_scene: 'group',
    peer_id: 10001,
    sender_id: 20002,
    message_seq: 30003,
    time: 1_700_000_000,
    segments: [{ type: 'text', data: { text: '戳我' } }],
    group: {},
    group_member: { role: 'admin' },
  },
} as EventMap['message_receive'];

const groupNudgeEvent: EventMap['group_nudge'] = {
  event_type: 'group_nudge',
  time: 1_700_000_001,
  self_id: 30003,
  data: {
    group_id: 10001,
    sender_id: 20002,
    receiver_id: 30003,
    display_action: '戳了戳',
    display_suffix: '测试[] .= \\',
    display_action_img_url: '',
  },
};

const groupJoinRequestEvent: EventMap['group_join_request'] = {
  event_type: 'group_join_request',
  time: 1_700_000_002,
  self_id: 30003,
  data: {
    group_id: 10001,
    notification_seq: 40004,
    is_filtered: true,
    initiator_id: 20002,
    comment: '申请入群',
  },
};

const groupReactionEvent: EventMap['group_message_reaction'] = {
  event_type: 'group_message_reaction',
  time: 1_700_000_003,
  self_id: 30003,
  data: {
    group_id: 10001,
    user_id: 20002,
    message_seq: 50005,
    face_id: '66',
    reaction_type: 'face',
    is_add: false,
  },
};

const friendFileUploadEvent: EventMap['friend_file_upload'] = {
  event_type: 'friend_file_upload',
  time: 1_700_000_004,
  self_id: 30003,
  data: {
    user_id: 20002,
    file_id: 'file-id',
    file_name: '测试.txt',
    file_size: 1024,
    file_hash: 'file-hash',
    is_self: true,
  },
};

const groupRecallEvent: EventMap['message_recall'] = {
  event_type: 'message_recall',
  time: 1_700_000_005,
  self_id: 30003,
  data: {
    message_scene: 'group',
    peer_id: 10001,
    message_seq: 60006,
    sender_id: 20002,
    operator_id: 70007,
    display_suffix: '',
  },
};

const groupContext: MessageContext = {
  event: groupMessageEvent,
  eventType: 'message_receive',
  eventTime: groupMessageEvent.time,
  selfId: groupMessageEvent.self_id,
  scene: 'group',
  peerId: 10001,
  senderId: 20002,
  messageSeq: 30003,
  groupId: 10001,
  groupRole: 'admin',
  originalText: '戳我',
  segments: [{ type: 'text', data: { text: '戳我' } }],
  mentionedUserIds: [],
};

test('管理命令可以解析查询、修改、添加和两种删除格式', () => {
  assert.deepEqual(parseManagementCommand('添加 默认 精确 问 戳我 答[api.send_group_nudge]戳啦'), {
    type: 'add',
    lexiconName: '默认',
    matchMode: 'exact',
    question: '戳我',
    answer: '[api.send_group_nudge]戳啦',
  });
  assert.deepEqual(parseManagementCommand('删除 默认 id 12'), {
    type: 'deleteById',
    lexiconName: '默认',
    entryId: 12,
  });
  assert.deepEqual(parseManagementCommand('删除 默认 问 戳我'), {
    type: 'deleteByQuestion',
    lexiconName: '默认',
    question: '戳我',
  });
  assert.deepEqual(parseManagementCommand('添加 精确 问 戳我 答 戳啦'), {
    type: 'add',
    matchMode: 'exact',
    question: '戳我',
    answer: '戳啦',
  });
  assert.deepEqual(parseManagementCommand('删除 id 12'), {
    type: 'deleteById',
    entryId: 12,
  });
  assert.deepEqual(parseManagementCommand('切换 其他'), {
    type: 'switch',
    lexiconName: '其他',
  });
  assert.deepEqual(parseManagementCommand('查询 12'), {
    type: 'query',
    entryId: 12,
  });
  assert.deepEqual(parseManagementCommand('查询 其他 12'), {
    type: 'query',
    lexiconName: '其他',
    entryId: 12,
  });
  assert.deepEqual(parseManagementCommand('修改 12 答 新回答'), {
    type: 'update',
    entryId: 12,
    question: undefined,
    answer: '新回答',
  });
  assert.deepEqual(parseManagementCommand('修改 12 问 新问题 答 新回答'), {
    type: 'update',
    entryId: 12,
    question: '新问题',
    answer: '新回答',
  });
  assert.deepEqual(parseManagementCommand('修改 其他 12 答 指定回答'), {
    type: 'update',
    lexiconName: '其他',
    entryId: 12,
    question: undefined,
    answer: '指定回答',
  });
  assert.deepEqual(parseManagementCommand('修改 其他 12 问 指定问题 答 指定回答'), {
    type: 'update',
    lexiconName: '其他',
    entryId: 12,
    question: '指定问题',
    answer: '指定回答',
  });
});

test('命令文本继承 Fraq 路由激活方式', () => {
  assert.equal(resolveCommandText('/词库 创建 群 main', [{ type: 'prefix', prefix: '/' }]), '词库 创建 群 main');
  assert.equal(resolveCommandText('词库 创建 群 main', [{ type: 'prefix', prefix: '/' }]), undefined);
  assert.equal(resolveCommandText('词库 创建 群 main', [{ type: 'direct' }]), '词库 创建 群 main');
  assert.equal(
    resolveCommandText('/词库 创建 群 main', [{ type: 'direct' }, { type: 'prefix', prefix: '/' }]),
    '词库 创建 群 main',
  );
});
test('模板词条支持嵌套定位、参数和转义', () => {
  assert.deepEqual(findInnermostTerm('前[api.动作.value=[词库.默认]]后'), {
    start: 15,
    end: 21,
    content: '词库.默认',
  });
  assert.deepEqual(parseTemplateTerm('api.send_friend_nudge.user_id=123.is_self=false'), {
    type: 'api',
    action: 'send_friend_nudge',
    parameters: { user_id: '123', is_self: 'false' },
  });
  assert.throws(() => parseTemplateTerm('变量旧.创建.A'), /不支持的词条命名空间/);
  assert.deepEqual(parseTemplateTerm('变量.创建.A'), {
    type: 'setVariable',
    name: 'A',
    value: '',
  });
  assert.deepEqual(parseTemplateTerm('变量.创建.A=内容'), {
    type: 'setVariable',
    name: 'A',
    value: '内容',
  });
  assert.deepEqual(parseTemplateTerm('变量.读取.A'), {
    type: 'getVariable',
    name: 'A',
  });
  assert.deepEqual(parseTemplateTerm('json.取值.响应.data.items.0.name'), {
    type: 'jsonValue',
    variableName: '响应',
    path: ['data', 'items', '0', 'name'],
  });
  assert.deepEqual(parseTemplateTerm('随机.int.1.10'), {
    type: 'random',
    kind: 'int',
    min: 1,
    max: 10,
  });
  assert.deepEqual(parseTemplateTerm('随机.range.-2.2'), {
    type: 'random',
    kind: 'range',
    min: -2,
    max: 2,
  });
  assert.deepEqual(parseTemplateTerm('随机.float'), { type: 'random', kind: 'float' });
  assert.deepEqual(parseTemplateTerm('随机.bool'), { type: 'random', kind: 'bool' });
  assert.deepEqual(parseTemplateTerm('随机.bool.0.25'), { type: 'random', kind: 'bool', probability: 0.25 });
  assert.throws(() => parseTemplateTerm('随机.float.0.1'), /随机\.float/);
  assert.throws(() => parseTemplateTerm('随机.bool.1.2'), /随机\.bool/);
  assert.throws(() => parseTemplateTerm('随机.bool.-0.1'), /随机\.bool/);
  assert.throws(() => parseTemplateTerm('随机.bool.1.1'), /随机\.bool/);
  assert.throws(() => parseTemplateTerm('随机.int.1'), /随机\.int词条格式/);
  assert.throws(() => parseTemplateTerm('随机.int.1.1'), /随机\.int/);
  assert.throws(() => parseTemplateTerm('随机.range.1.0'), /随机\.range/);
  assert.throws(() => parseTemplateTerm('随机.range.1.1.2'), /随机\.range词条格式/);
  assert.deepEqual(parseTemplateTerm('文件.打开.notes\\.txt.读取'), {
    type: 'fileOpen',
    fileName: 'notes.txt',
    mode: '读取',
  });
  assert.deepEqual(
    parseTemplateTerm(
      '请求.GET.url.https://example.com.参数={"q":"fraq"}.请求头={"Accept":"application/json"}.超时时间=10',
    ),
    {
      type: 'request',
      method: 'GET',
      url: 'https://example.com',
      parameters: '{"q":"fraq"}',
      headers: '{"Accept":"application/json"}',
      result: 'text',
      timeoutSeconds: 10,
    },
  );
  assert.deepEqual(parseTemplateTerm('请求.post.url.https://example.com'), {
    type: 'request',
    method: 'POST',
    url: 'https://example.com',
    parameters: undefined,
    headers: undefined,
    result: 'text',
    timeoutSeconds: 10,
  });
  assert.deepEqual(parseTemplateTerm('请求.GET.url.https://example.com.result=json'), {
    type: 'request',
    method: 'GET',
    url: 'https://example.com',
    parameters: undefined,
    headers: undefined,
    result: 'json',
    timeoutSeconds: 10,
  });
  assert.deepEqual(parseTemplateTerm('event.data.group_id'), {
    type: 'event',
    path: ['data', 'group_id'],
  });
  assert.deepEqual(parseTemplateTerm('消息.读取.mention.user_id'), {
    type: 'messageValue',
    segmentType: 'mention',
    path: ['user_id'],
  });
  assert.deepEqual(parseTemplateTerm('消息.构建.text.内容'), {
    type: 'messageBuild',
    segmentType: 'text',
    content: '内容',
  });
  assert.deepEqual(parseTemplateTerm('词库.拒绝执行'), { type: 'executionStop' });
  assert.deepEqual(parseTemplateTerm('逻辑.休眠.1.5'), { type: 'sleep', milliseconds: 1500 });
  assert.deepEqual(parseTemplateTerm('逻辑.or.文本1.文本2'), {
    type: 'logic',
    operation: 'or',
    values: ['文本1', '文本2'],
  });
  assert.deepEqual(parseTemplateTerm('逻辑.in.A.B.A'), {
    type: 'logic',
    operation: 'in',
    values: ['A', 'B', 'A'],
  });
  assert.deepEqual(parseTemplateTerm('逻辑.notin.A.B.C'), {
    type: 'logic',
    operation: 'notin',
    values: ['A', 'B', 'C'],
  });
  assert.deepEqual(parseTemplateTerm('逻辑.等于.A.A'), {
    type: 'logic',
    operation: '等于',
    values: ['A', 'A'],
  });
  assert.deepEqual(parseTemplateTerm('逻辑.不等于.A.B'), {
    type: 'logic',
    operation: '不等于',
    values: ['A', 'B'],
  });
  assert.deepEqual(parseTemplateTerm('逻辑.请求用户输入.请输入名字'), {
    type: 'requestInput',
    prompt: '请输入名字',
    timeoutSeconds: undefined,
    timeoutMessage: '会话超时',
  });
  assert.deepEqual(parseTemplateTerm('逻辑.请求用户输入.提示.消息'), {
    type: 'requestInput',
    prompt: '提示.消息',
    timeoutSeconds: undefined,
    timeoutMessage: '会话超时',
  });
  assert.deepEqual(parseTemplateTerm('逻辑.请求用户输入.提示文本.超时时间=30.超时提示=会话超时'), {
    type: 'requestInput',
    prompt: '提示文本',
    timeoutSeconds: 30,
    timeoutMessage: '会话超时',
  });
  assert.deepEqual(parseTemplateTerm('逻辑.请求用户输入.提示.消息.超时提示=请重新开始'), {
    type: 'requestInput',
    prompt: '提示.消息',
    timeoutSeconds: undefined,
    timeoutMessage: '请重新开始',
  });
  assert.deepEqual(parseTemplateTerm('逻辑.请求用户输入.提示文本.超时时间=60'), {
    type: 'requestInput',
    prompt: '提示文本',
    timeoutSeconds: 60,
    timeoutMessage: '会话超时',
  });
  assert.equal(DEFAULT_USER_INPUT_TIMEOUT_MS, 30_000);
  assert.equal(DEFAULT_USER_INPUT_TIMEOUT_MESSAGE, '会话超时');
  assert.throws(() => parseTemplateTerm('逻辑.请求用户输入'), /请求用户输入词条格式/);
  assert.throws(() => parseTemplateTerm('逻辑.请求用户输入.请输入.超时时间=0'), /有效的正数秒数/);
  assert.throws(() => parseTemplateTerm('逻辑.请求用户输入.请输入.超时提示='), /超时提示不能为空/);
  assert.throws(() => parseTemplateTerm('逻辑.请求用户输入.请输入.超时时间=30.超时时间=60'), /不能重复设置超时时间/);
  assert.throws(() => parseTemplateTerm('逻辑.or.唯一参数'), /逻辑词条格式/);
  assert.throws(() => parseTemplateTerm('消息.读取.mention'), /消息读取词条格式/);
  assert.throws(() => parseTemplateTerm('消息.取值.mention.user_id'), /不支持的消息操作：取值/);
  assert.throws(() => parseTemplateTerm('词库.拒绝执行.额外'), /词库词条格式/);
  assert.throws(() => parseTemplateTerm('逻辑.休眠.0'), /有效的正数秒数/);
  assert.throws(() => parseTemplateTerm('逻辑.休眠.不是数字'), /有效的正数秒数/);
  assert.throws(() => parseTemplateTerm('逻辑.休眠.1.2.3'), /有效的正数秒数/);
  assert.throws(() => parseTemplateTerm('逻辑.等于.A'), /逻辑.等于词条格式/);
  assert.throws(() => parseTemplateTerm('逻辑.不等于.A.B.C'), /逻辑.不等于词条格式/);
  assert.throws(() => parseTemplateTerm('消息.构建.text.内容.多余'), /消息构建词条格式/);
  assert.throws(() => parseTemplateTerm('json.取值.A'), /JSON 取值词条格式/);
  assert.throws(() => parseTemplateTerm('json.读取.A.key'), /不支持的 JSON 操作/);
  assert.throws(() => parseTemplateTerm('is.mention.user_id'), /不支持的词条命名空间/);
  assert.throws(() => parseTemplateTerm('文件.打开.notes'), /文件打开词条格式/);
  assert.throws(() => parseTemplateTerm('请求.GET.url.https://example.com.超时时间=0'), /超时时间/);
  assert.throws(() => parseTemplateTerm('请求.GET.url.https://example.com.result=html'), /只能是 text 或 json/);
  assert.equal(findInnermostTerm('普通文本\\[不是词条\\]'), undefined);
});

test('随机词条使用 Fraq RandomService 生成区间随机数', async (context) => {
  const harness = createHarness(context);
  const random = new RandomService({ seed: 12345, sequence: 67890 });
  const template = new TemplateService(harness.service, new ApiActionRegistry(), {} as MilkyClient, {}, random);

  const intResult = Number(await template.render('[随机.int.5.15]', groupContext));
  const rangeResult = Number(await template.render('[随机.range.5.15]', groupContext));
  const floatResult = Number(await template.render('[随机.float]', groupContext));
  const boolResult = await template.render('[随机.bool.1]', groupContext);
  assert.ok(intResult >= 5 && intResult < 15);
  assert.ok(rangeResult >= 5 && rangeResult <= 15);
  assert.ok(floatResult >= 0 && floatResult < 1);
  assert.equal(boolResult, 'true');
});

test('文件打开词条按中文模式操作并限制在 data 目录', async (context) => {
  const harness = createHarness(context);
  const dataDirectory = mkdtempSync(join(tmpdir(), 'fraq-plugin-lexicon-data-'));
  context.after(() => rmSync(dataDirectory, { recursive: true, force: true }));
  writeFileSync(join(dataDirectory, 'notes.txt'), '原始内容', 'utf8');

  const template = new TemplateService(harness.service, new ApiActionRegistry(), {} as MilkyClient, {
    fileService: new FileService(dataDirectory),
  });

  assert.equal(await template.render('[文件.打开.notes\\.txt.读取]', groupContext), '原始内容');
  for (const mode of ['读写', '同步读取', '同步读写', '追加写入', '追加读写', '同步追加写入', '同步追加读写']) {
    assert.equal(await template.render(`[文件.打开.notes\\.txt.${mode}]`, groupContext), '原始内容');
  }

  for (const mode of ['覆盖写入', '覆盖读写']) {
    const fileName = `${mode}.txt`;
    writeFileSync(join(dataDirectory, fileName), '待清空', 'utf8');
    assert.equal(await template.render(`[文件.打开.${mode}\\.txt.${mode}]`, groupContext), '');
    assert.equal(readFileSync(join(dataDirectory, fileName), 'utf8'), '');
  }

  for (const mode of ['独占覆盖写入', '独占覆盖读写', '独占追加写入', '独占追加读写']) {
    assert.equal(await template.render(`[文件.打开.${mode}\\.txt.${mode}]`, groupContext), '');
    await assert.rejects(() => template.render(`[文件.打开.${mode}\\.txt.${mode}]`, groupContext), /打开文件.*失败/);
  }

  await assert.rejects(() => new FileService(dataDirectory).open('../outside.txt', '读取'), /不能超出 data 目录/);
  await assert.rejects(() => template.render('[文件.打开.notes\\.txt.未知]', groupContext), /不支持的文件操作方式/);
});

test('请求词条执行 HTTP 请求、支持参数请求头、响应类型和词条级超时', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const requestService = new RequestService(
    async (input, init) => {
      calls.push({ url: String(input), init });
      if (String(input).endsWith('/json')) {
        return new Response('{"name":"小明"}', { status: 200 });
      }
      if (String(input).endsWith('/invalid-json')) {
        return new Response('不是 JSON', { status: 200 });
      }
      return new Response('响应内容', { status: 200 });
    },
    (async () => [{ address: '93.184.216.34', family: 4 }]) as never,
  );
  const service = new TemplateService({} as never, new ApiActionRegistry(), {} as MilkyClient, { requestService });

  assert.equal(
    await service.render(
      '[请求.GET.url.https://example.com/search.参数={"q":"fraq"}.请求头={"X-Test":"yes"}.result=text.超时时间=10]',
      groupContext,
    ),
    '响应内容',
  );
  assert.equal(calls[0].url, 'https://example.com/search?q=fraq');
  assert.deepEqual(Object.fromEntries(new Headers(calls[0].init?.headers).entries()), { 'x-test': 'yes' });
  assert.equal(calls[0].init?.body, undefined);

  assert.equal(
    await service.render('[请求.GET.url.https://example.com/json.result=json]', groupContext),
    '{"name":"小明"}',
  );
  await assert.rejects(
    () => service.render('[请求.GET.url.https://example.com/invalid-json.result=json]', groupContext),
    /不是有效的 JSON/,
  );

  await assert.rejects(() => service.render('[请求.GET.url.http://127.0.0.1]', groupContext), /本机或内网/);
  await assert.rejects(
    () => service.render('[请求.GET.url.https://example.com.参数=无效]', groupContext),
    /参数必须是有效的 JSON/,
  );
});

test('逻辑判断块支持否则判断、否则和嵌套配对', () => {
  const source =
    '[逻辑.判断][逻辑.or.true.false]主分支[逻辑.否则判断][逻辑.in.B.A.B]次分支[逻辑.否则]兜底[逻辑.判断.结束]';

  assert.deepEqual(parseConditionalBlock(source), [
    { condition: '[逻辑.or.true.false]', content: '主分支' },
    { condition: '[逻辑.in.B.A.B]', content: '次分支' },
    { content: '兜底' },
  ]);
  assert.equal(findConditionalBlock(`前${source}后`)?.source, source);
  assert.throws(() => findConditionalBlock('[逻辑.否则]'), /缺少对应/);
  assert.throws(() => findConditionalBlock('[逻辑.判断][逻辑.or.true.false]内容'), /缺少.*结束/);
});

test('事件列表覆盖全部 Milky 事件', () => {
  assert.equal(MILKY_EVENT_NAMES.length, 21);
  assert.ok(MILKY_EVENT_NAMES.includes('bot_offline'));
  assert.ok(MILKY_EVENT_NAMES.includes('message_receive'));
  assert.ok(MILKY_EVENT_NAMES.includes('group_file_upload'));
});

test('匹配优先级遵循精确、作用域、长度和 ID', (context) => {
  const harness = createHarness(context);
  const global = harness.service.createLexicon('全局库', 'global', groupContext);
  const groupFuzzy = harness.service.createLexicon('群模糊', 'group', groupContext);
  harness.service.enableGlobalLexicon(global.name, groupContext, true);
  harness.repository.addEntry(global.id, 'exact', '戳我', '全局精确', 1);
  harness.repository.addEntry(groupFuzzy.id, 'fuzzy', '戳', '群模糊', 1);

  assert.equal(harness.service.matchMessage(groupContext)?.answer, '全局精确');

  const groupExact = harness.service.createLexicon('群精确', 'group', groupContext);
  harness.repository.addEntry(groupExact.id, 'exact', '戳我', '群精确', 1);
  assert.equal(harness.service.matchMessage(groupContext)?.answer, '群精确');

  const lengthContext = { ...groupContext, originalText: '今天请戳我一下' };
  const long = harness.service.createLexicon('长问题', 'group', groupContext);
  const short = harness.service.createLexicon('短问题', 'group', groupContext);
  harness.repository.addEntry(short.id, 'fuzzy', '戳', '短', 1);
  harness.repository.addEntry(long.id, 'fuzzy', '戳我一下', '长', 1);
  assert.equal(harness.service.matchMessage(lengthContext)?.answer, '长');
});

test('默认词库会自动创建并支持切换管理目标', (context) => {
  const harness = createHarness(context);
  const friendContext = { ...groupContext, scene: 'friend' as const, groupId: undefined, groupRole: undefined };

  const globalDefault = harness.service.ensureGlobalDefault(1);
  assert.equal(globalDefault.name, '默认');
  assert.equal(harness.service.ensureDefaultLexicon(friendContext).id, globalDefault.id);

  const groupDefault = harness.service.ensureDefaultLexicon(groupContext);
  assert.equal(groupDefault.name, '默认');
  const defaultEntry = harness.service.addEntry(groupDefault, 'exact', '默认问题', '默认回答', groupContext.senderId);
  assert.equal(defaultEntry.lexiconId, groupDefault.id);

  const other = harness.service.createLexicon('其他', 'group', groupContext);
  harness.service.switchLexicon(other.name, groupContext);
  const activeLexicon = harness.service.resolveManageableLexicon(undefined, groupContext);
  const switchedEntry = harness.service.addEntry(activeLexicon, 'exact', '其他问题', '其他回答', groupContext.senderId);

  assert.equal(switchedEntry.lexiconId, other.id);
  assert.equal(activeLexicon.id, other.id);
});

test('词条查询默认使用当前词库并校验指定词库', (context) => {
  const harness = createHarness(context);
  const defaultLexicon = harness.service.ensureDefaultLexicon(groupContext);
  const defaultEntry = harness.service.addEntry(defaultLexicon, 'exact', '默认问题', '默认回答', groupContext.senderId);
  const other = harness.service.createLexicon('其他', 'group', groupContext);
  const otherEntry = harness.service.addEntry(other, 'fuzzy', '其他问题', '其他回答', groupContext.senderId);

  assert.equal(harness.service.getLexiconEntry(defaultLexicon, defaultEntry.id).answer, '默认回答');
  assert.equal(harness.service.getLexiconEntry(other, otherEntry.id).matchMode, 'fuzzy');
  assert.throws(() => harness.service.getLexiconEntry(defaultLexicon, otherEntry.id), /没有 ID/);

  harness.service.switchLexicon(other.name, groupContext);
  const currentLexicon = harness.service.resolveManageableLexicon(undefined, groupContext);
  assert.equal(harness.service.getLexiconEntry(currentLexicon, otherEntry.id).question, '其他问题');
});

test('词条修改支持保留问题或同时更新问答', (context) => {
  const harness = createHarness(context);
  const defaultLexicon = harness.service.ensureDefaultLexicon(groupContext);
  const first = harness.service.addEntry(defaultLexicon, 'exact', '原问题', '原回答', groupContext.senderId);
  const second = harness.service.addEntry(defaultLexicon, 'exact', '保留问题', '第二回答', groupContext.senderId);
  const other = harness.service.createLexicon('其他', 'group', groupContext);
  const otherEntry = harness.service.addEntry(other, 'fuzzy', '其他问题', '其他回答', groupContext.senderId);

  const answerOnly = harness.service.updateEntry(defaultLexicon, first.id, undefined, '新回答');
  assert.equal(answerOnly.question, '原问题');
  assert.equal(answerOnly.answer, '新回答');
  assert.equal(answerOnly.matchMode, 'exact');
  assert.equal(harness.repository.getEntryById(first.id)?.answer, '新回答');

  const questionAndAnswer = harness.service.updateEntry(other, otherEntry.id, '新问题', '新指定回答');
  assert.equal(questionAndAnswer.question, '新问题');
  assert.equal(questionAndAnswer.answer, '新指定回答');
  assert.equal(questionAndAnswer.matchMode, 'fuzzy');

  assert.throws(() => harness.service.updateEntry(defaultLexicon, otherEntry.id, undefined, '错误回答'), /没有 ID/);
  assert.throws(() => harness.service.updateEntry(defaultLexicon, second.id, '原问题', '冲突回答'), /已经存在/);
});

test('词条删除复用已解析词库并保留错误提示', (context) => {
  const harness = createHarness(context);
  const lexicon = harness.service.ensureDefaultLexicon(groupContext);
  const exact = harness.service.addEntry(lexicon, 'exact', '待删除', '精确回答', groupContext.senderId);
  const fuzzy = harness.service.addEntry(lexicon, 'fuzzy', '待删除', '模糊回答', groupContext.senderId);

  assert.equal(harness.service.deleteEntriesByQuestion(lexicon, '待删除'), 2);
  assert.equal(harness.repository.getEntryById(exact.id), undefined);
  assert.equal(harness.repository.getEntryById(fuzzy.id), undefined);

  const byId = harness.service.addEntry(lexicon, 'exact', '按 ID 删除', '回答', groupContext.senderId);
  harness.service.deleteEntryById(lexicon, byId.id);
  assert.equal(harness.repository.getEntryById(byId.id), undefined);
  assert.throws(() => harness.service.deleteEntryById(lexicon, byId.id), /没有 ID/);
});

test('词库词条可以无固定深度地迭代解析', async (context) => {
  const harness = createHarness(context);
  const chainLength = 120;

  for (let index = 0; index < chainLength; index += 1) {
    const name = `链${index}`;
    const lexicon = harness.service.createLexicon(name, 'group', groupContext);
    const answer = index === chainLength - 1 ? '解析完成' : `[词库.链${index + 1}]`;
    harness.repository.addEntry(lexicon.id, 'exact', groupContext.originalText, answer, 1);
  }

  const first = harness.service.matchMessage(groupContext, '链0');
  assert.ok(first);
  assert.equal(await harness.template.render(first.answer, groupContext), '解析完成');
});

test('嵌套词库问题创建的变量会传递到外层回答', async (context) => {
  const harness = createHarness(context);
  const lexicon = harness.service.createLexicon('嵌套变量', 'group', groupContext);
  harness.repository.addEntry(lexicon.id, 'exact', '[变量.创建.来源=嵌套词库]戳我', '已命中', 1);

  const output = await harness.template.render('[词库.嵌套变量][变量.读取.来源]', groupContext);

  assert.equal(output, '已命中嵌套词库');
});

test('词库循环引用会返回明确错误', async (context) => {
  const harness = createHarness(context);
  const first = harness.service.createLexicon('循环一', 'group', groupContext);
  const second = harness.service.createLexicon('循环二', 'group', groupContext);
  harness.repository.addEntry(first.id, 'exact', groupContext.originalText, '[词库.循环二]', 1);
  harness.repository.addEntry(second.id, 'exact', groupContext.originalText, '[词库.循环一]', 1);

  await assert.rejects(() => harness.template.render('[词库.循环一]', groupContext), /循环引用/);
});

test('变量词条支持创建、读取和无限嵌套解析', async (context) => {
  const harness = createHarness(context);
  const lexicon = harness.service.createLexicon('变量词库', 'group', groupContext);
  harness.repository.addEntry(lexicon.id, 'exact', groupContext.originalText, '最终内容', 1);

  const output = await harness.template.render(
    '[变量.创建.A=[变量.创建.B=[词库.变量词库]][变量.读取.B]][变量.读取.A]',
    groupContext,
  );

  assert.equal(output, '最终内容');
});

test('JSON 取值词条支持对象、数组、嵌套解析和明确错误', async (context) => {
  const harness = createHarness(context);
  const source = '[变量.创建.响应={"data":{"user":{"name":"小明"}}}]';

  assert.equal(await harness.template.render(`${source}[json.取值.响应.data.user.name]`, groupContext), '小明');
  assert.equal(
    await harness.template.render(
      `[变量.创建.变量名=响应][变量.创建.字段名=name]${source}[json.取值.[变量.读取.变量名].data.user.[变量.读取.字段名]]`,
      groupContext,
    ),
    '小明',
  );
  assert.deepEqual(JSON.parse(await harness.template.render(`${source}[json.取值.响应.data.user]`, groupContext)), {
    name: '小明',
  });
  assert.equal(
    await harness.template.render('[变量.创建.事件=[event.data]][json.取值.事件.segments.0.data.text]', groupContext),
    '戳我',
  );
  await assert.rejects(() => harness.template.render('[json.取值.未创建.key]', groupContext), /尚未创建/);
  await assert.rejects(
    () => harness.template.render('[变量.创建.A=不是 JSON][json.取值.A.key]', groupContext),
    /不是有效的 JSON/,
  );
  await assert.rejects(
    () => harness.template.render(`${source}[json.取值.响应.data.not_exists]`, groupContext),
    /不存在/,
  );
});

test('JSON 取值词条在问题与回答中共享问题变量', async (context) => {
  const harness = createHarness(context);
  const lexicon = harness.service.createLexicon('JSON问答', 'group', groupContext);
  harness.repository.addEntry(
    lexicon.id,
    'exact',
    '[变量.创建.响应={"question":"戳我","answer":"JSON 命中"}][json.取值.响应.question]',
    '[json.取值.响应.answer]',
    1,
  );

  const match = harness.service.matchMessage(groupContext);
  assert.ok(match);
  assert.equal(await harness.template.render(match.answer, groupContext, match.questionVariables), 'JSON 命中');
});

test('计次循环块支持嵌套定位和控制词条解析', () => {
  const source = '前[逻辑.计次循环.[变量.读取.N]]A[逻辑.计次循环.2]B[逻辑.计次循环尾][逻辑.计次循环尾]后';
  const block = findCountedLoopBlock(source);

  assert.ok(block);
  assert.equal(block.countExpression, '[变量.读取.N]');
  assert.equal(block.body, 'A[逻辑.计次循环.2]B[逻辑.计次循环尾]');
  assert.deepEqual(parseTemplateTerm('循环.退出'), { type: 'loopControl', control: 'break' });
  assert.deepEqual(parseTemplateTerm('循环.跳过'), { type: 'loopControl', control: 'continue' });
  assert.throws(() => findCountedLoopBlock('[逻辑.计次循环.2]A'), /缺少/);
  assert.throws(() => findCountedLoopBlock('[逻辑.计次循环尾]'), /未配对/);
});

test('逻辑词条显式区分文本操作和条件运算', () => {
  const logicService = new LogicService();

  assert.equal(logicService.resolveText('or', ['变量1', '变量2']), '变量1');
  assert.equal(logicService.resolveText('or', ['', '变量2', '文本1']), '变量2');
  assert.equal(logicService.resolveText('and', ['文本1', '文本2']), '文本1文本2');
  assert.throws(() => logicService.resolveText('in', ['A', 'A']), /只能用作/);

  assert.equal(logicService.resolveCondition('or', ['false', 'true']), true);
  assert.equal(logicService.resolveCondition('and', ['true', 'true']), true);
  assert.equal(logicService.resolveCondition('and', ['true', 'false']), false);
  assert.equal(logicService.resolveCondition('in', ['A', 'B', 'A']), true);
  assert.equal(logicService.resolveCondition('in', ['A', 'B', 'C']), false);
  assert.equal(logicService.resolveCondition('notin', ['A', 'B', 'C']), true);
  assert.equal(logicService.resolveCondition('notin', ['A', 'B', 'A']), false);
  assert.equal(logicService.resolveCondition('等于', ['A', 'A']), true);
  assert.equal(logicService.resolveCondition('等于', ['A', 'a']), false);
  assert.equal(logicService.resolveCondition('不等于', ['A', 'B']), true);
  assert.equal(logicService.resolveCondition('不等于', ['A', 'A']), false);
  assert.throws(() => logicService.resolveCondition('or', ['1', 'true']), /只支持 true 或 false/);
  assert.throws(() => logicService.resolveCondition('or', ['TRUE', 'false']), /只支持 true 或 false/);
  assert.throws(() => logicService.resolveCondition('or', [' true ', 'false']), /只支持 true 或 false/);
  assert.throws(() => logicService.resolveCondition('or', ['文本1', 'true']), /只支持 true 或 false/);
  assert.throws(() => logicService.resolveCondition('and', ['1', 'true']), /只支持 true 或 false/);
  assert.throws(() => logicService.resolveCondition('and', ['TRUE', 'false']), /只支持 true 或 false/);
  assert.throws(() => logicService.resolveCondition('and', [' true ', 'false']), /只支持 true 或 false/);
  assert.throws(() => logicService.resolveCondition('and', ['是', 'true']), /只支持 true 或 false/);
  assert.throws(() => logicService.resolveCondition('等于', ['A', 'B', 'C']), /两个非空参数/);
  assert.throws(() => logicService.resolveText('等于', ['A', 'A']), /只能用作/);
  assert.throws(() => logicService.resolveText('不等于', ['A', 'B']), /只能用作/);
  assert.throws(() => logicService.resolveText('notin', ['A', 'B']), /只能用作/);
  assert.throws(() => logicService.resolveText('or', ['唯一参数']), /至少需要两个/);
});

test('逻辑条件支持问题、回答、可选分支和无限嵌套', async (context) => {
  const harness = createHarness(context);
  const lexicon = harness.service.createLexicon('逻辑模板', 'group', groupContext);
  harness.repository.addEntry(
    lexicon.id,
    'exact',
    '[逻辑.判断][逻辑.等于.戳我.戳我]戳我[逻辑.否则]其他[逻辑.判断.结束]',
    '[逻辑.判断][逻辑.and.[逻辑.or.false.true].true]通过[逻辑.否则]失败[逻辑.判断.结束]',
    1,
  );

  const match = harness.service.matchMessage(groupContext);
  assert.ok(match);
  assert.equal(await harness.template.render(match.answer, groupContext), '通过');
  assert.equal(await harness.template.render('[逻辑.or.文本1.文本2]', groupContext), '文本1');
  assert.equal(
    await harness.template.render(
      '[逻辑.判断][逻辑.and.true.false]主分支[逻辑.否则判断][逻辑.in.B.A.B]次分支[逻辑.否则]兜底[逻辑.判断.结束]',
      groupContext,
    ),
    '次分支',
  );
  assert.equal(
    await harness.template.render(
      '[逻辑.判断][逻辑.or.true.false]外[逻辑.判断][逻辑.in.A.A]内[逻辑.判断.结束][逻辑.否则]错误[逻辑.判断.结束]',
      groupContext,
    ),
    '外内',
  );
  assert.equal(
    await harness.template.render(
      '[变量.创建.A=原][逻辑.判断][逻辑.in.[变量.创建.A=新][变量.读取.A].其他]错误[逻辑.否则][变量.读取.A][逻辑.判断.结束]',
      groupContext,
    ),
    '原',
  );
  assert.equal(
    await harness.template.render('[逻辑.判断][逻辑.and.true.false]不会输出[逻辑.判断.结束]', groupContext),
    '',
  );
  assert.equal(
    await harness.template.render(
      '[变量.创建.A=内容][逻辑.判断][逻辑.等于.[变量.读取.A].内容]相同[逻辑.否则]不同[逻辑.判断.结束]',
      groupContext,
    ),
    '相同',
  );
  assert.equal(
    await harness.template.render('[逻辑.判断][逻辑.不等于.A.B]不同[逻辑.否则]相同[逻辑.判断.结束]', groupContext),
    '不同',
  );
  assert.equal(
    await harness.template.render('[逻辑.判断][逻辑.notin.A.B.C]不包含[逻辑.否则]包含[逻辑.判断.结束]', groupContext),
    '不包含',
  );
  await assert.rejects(() => harness.template.render('[逻辑.in.A.A]', groupContext), /只能用作/);
  await assert.rejects(() => harness.template.render('[逻辑.notin.A.B]', groupContext), /只能用作/);
  await assert.rejects(() => harness.template.render('[逻辑.等于.A.A]', groupContext), /只能用作/);
});

test('逻辑.or会跳过空值、未创建变量和不存在的消息段', async (context) => {
  const harness = createHarness(context);

  assert.equal(await harness.template.render('[逻辑.or.[变量.读取.未创建].备用文本]', groupContext), '备用文本');
  assert.equal(
    await harness.template.render('[变量.创建.空=][逻辑.or.[变量.读取.空].备用文本]', groupContext),
    '备用文本',
  );
  assert.equal(
    await harness.template.render('[逻辑.or.[消息.读取.mention.user_id].备用文本]', groupContext),
    '备用文本',
  );
  await assert.rejects(() => harness.template.render('[变量.读取.未创建]', groupContext), /尚未创建/);
  await assert.rejects(
    () => harness.template.render('[逻辑.or.[变量.读取.未创建].[变量.读取.仍未创建]]', groupContext),
    /没有可用参数/,
  );
});

test('计次循环支持固定次数、变量次数和无限嵌套', async (context) => {
  const harness = createHarness(context);

  assert.equal(await harness.template.render('[逻辑.计次循环.3]A[逻辑.计次循环尾]', groupContext), 'AAA');
  assert.equal(await harness.template.render('[逻辑.计次循环.0]A[逻辑.计次循环尾]', groupContext), '');
  assert.equal(
    await harness.template.render('[变量.创建.N=2][逻辑.计次循环.[变量.读取.N]]B[逻辑.计次循环尾]', groupContext),
    'BB',
  );
  assert.equal(
    await harness.template.render(
      '[逻辑.计次循环.2]A[逻辑.计次循环.2]B[逻辑.计次循环尾][逻辑.计次循环尾]',
      groupContext,
    ),
    'ABBABB',
  );
});

test('循环退出和跳过作用于最近一层循环', async (context) => {
  const harness = createHarness(context);

  assert.equal(await harness.template.render('[逻辑.计次循环.3]A[循环.跳过]B[逻辑.计次循环尾]', groupContext), 'AAA');
  assert.equal(await harness.template.render('[逻辑.计次循环.3]A[循环.退出]B[逻辑.计次循环尾]', groupContext), 'A');
  assert.equal(
    await harness.template.render(
      '[逻辑.计次循环.2]X[逻辑.计次循环.3]Y[循环.退出]Z[逻辑.计次循环尾]W[逻辑.计次循环尾]',
      groupContext,
    ),
    'XYWXYW',
  );
  assert.equal(
    await harness.template.render(
      '[逻辑.计次循环.2][逻辑.判断][逻辑.and.false.true][循环.跳过][逻辑.否则]A[逻辑.判断.结束]B[逻辑.计次循环尾]',
      groupContext,
    ),
    'ABAB',
  );
});

test('计次循环校验次数、作用域和问题模板', async (context) => {
  const harness = createHarness(context);

  await assert.rejects(() => harness.template.render('[循环.退出]', groupContext), /只能用在计次循环/);
  await assert.rejects(
    () => harness.template.render('[逻辑.计次循环.-1]A[逻辑.计次循环尾]', groupContext),
    /0 到 10000/,
  );
  await assert.rejects(
    () => harness.template.render('[逻辑.计次循环.1.5]A[逻辑.计次循环尾]', groupContext),
    /0 到 10000/,
  );
  await assert.rejects(
    () => harness.template.render('[变量.创建.N][逻辑.计次循环.[变量.读取.N]]A[逻辑.计次循环尾]', groupContext),
    /0 到 10000/,
  );

  const loopContext = { ...groupContext, originalText: '戳戳我' };
  const lexicon = harness.service.createLexicon('循环问题', 'group', loopContext);
  harness.repository.addEntry(lexicon.id, 'exact', '[逻辑.计次循环.2]戳[逻辑.计次循环尾]我', '命中', 1);
  assert.ok(harness.service.matchMessage(loopContext));
});

test('词库群主和管理员常量匹配发送者角色', async (context) => {
  const harness = createHarness(context);
  const lexicon = harness.service.createLexicon('角色', 'group', groupContext);
  harness.repository.addEntry(lexicon.id, 'exact', '[词库.群主]戳我', '群主专用', 1);
  harness.repository.addEntry(lexicon.id, 'exact', '[词库.管理员]戳我', '管理员专用', 1);
  harness.repository.addEntry(
    lexicon.id,
    'exact',
    '[逻辑.判断][逻辑.or.[词库.群主].[词库.管理员]]管理戳我[逻辑.判断.结束]',
    '条件命中',
    1,
  );

  assert.equal(await harness.template.render('[词库.群主]', groupContext), 'false');
  assert.equal(await harness.template.render('[词库.管理员]', groupContext), 'true');
  assert.equal(await harness.template.render('[词库.群主]', { ...groupContext, groupRole: 'owner' }), 'true');
  assert.equal(await harness.template.render('[词库.群主]', { ...groupContext, groupRole: undefined }), 'false');

  const memberContext = { ...groupContext, originalText: '戳我', groupRole: 'member' as const };
  assert.equal(harness.service.matchMessage(memberContext), undefined);
  assert.equal(harness.service.matchMessage({ ...groupContext, originalText: '戳我' })?.answer, '管理员专用');
  assert.equal(
    harness.service.matchMessage({ ...groupContext, originalText: '戳我', groupRole: 'owner' })?.answer,
    '群主专用',
  );
  assert.equal(harness.service.matchMessage({ ...groupContext, originalText: '管理戳我' })?.answer, '条件命中');
  assert.equal(
    harness.service.matchMessage({ ...groupContext, originalText: '管理戳我', groupRole: 'member' }),
    undefined,
  );
});

test('逻辑 not 和真假常量支持文本与条件模式', async (context) => {
  const harness = createHarness(context);
  const lexicon = harness.service.createLexicon('逻辑常量', 'group', groupContext);
  harness.repository.addEntry(
    lexicon.id,
    'exact',
    '[逻辑.判断][逻辑.not.[词库.群主]]非群主[逻辑.判断.结束]',
    '文本命中',
    1,
  );
  harness.repository.addEntry(
    lexicon.id,
    'exact',
    '[逻辑.判断][逻辑.or.[逻辑.真].[逻辑.假]]真或假[逻辑.判断.结束]',
    '条件命中',
    1,
  );

  assert.deepEqual(parseTemplateTerm('逻辑.not.[变量.读取.A]'), {
    type: 'logicNot',
    value: '[变量.读取.A]',
  });
  assert.deepEqual(parseTemplateTerm('逻辑.真'), { type: 'logicConstant', value: true });
  assert.deepEqual(parseTemplateTerm('逻辑.假'), { type: 'logicConstant', value: false });
  assert.throws(() => parseTemplateTerm('逻辑.not'), /格式应为/);
  assert.throws(() => parseTemplateTerm('逻辑.真.额外'), /格式应为/);

  const template = harness.template;
  assert.equal(await template.render('[逻辑.真]|[逻辑.假]', groupContext), 'true|false');
  assert.equal(await template.render('[逻辑.not.[逻辑.真]]', groupContext), 'false');
  assert.equal(await template.render('[逻辑.not.[逻辑.假]]', groupContext), 'true');
  assert.equal(await template.render('[逻辑.not.文本]', groupContext), 'false');
  assert.equal(await template.render('[逻辑.not.[变量.创建.A]]', groupContext), 'true');
  assert.equal(await template.render('[逻辑.not.false]', groupContext), 'true');

  const memberContext = { ...groupContext, originalText: '非群主', groupRole: 'member' as const };
  const ownerContext = { ...groupContext, originalText: '非群主', groupRole: 'owner' as const };
  assert.equal(harness.service.matchMessage(memberContext)?.answer, '文本命中');
  assert.equal(
    harness.service.matchMessage({ ...groupContext, originalText: '非群主', groupRole: 'admin' })?.answer,
    '文本命中',
  );
  assert.equal(harness.service.matchMessage(ownerContext), undefined);
  assert.equal(harness.service.matchMessage({ ...groupContext, originalText: '真或假' })?.answer, '条件命中');
});
test('词库拒绝执行会停止当前回答并跳过后续词条', async (context) => {
  const harness = createHarness(context);
  const calls: string[] = [];
  const actions = new ApiActionRegistry();
  actions.register('before', () => {
    calls.push('before');
    return '';
  });
  actions.register('after', () => {
    calls.push('after');
    return '';
  });
  const template = new TemplateService(harness.service, actions, {} as MilkyClient);

  assert.equal(await template.render('[api.before]前[词库.拒绝执行]后[api.after]不输出', groupContext), '前');
  assert.deepEqual(calls, ['before']);
  assert.equal(await template.render('前[逻辑.计次循环.3]A[词库.拒绝执行]B[逻辑.计次循环尾]后', groupContext), '前A');
  await assert.rejects(
    () => template.render('[逻辑.计次循环.[词库.拒绝执行]]A[逻辑.计次循环尾]', groupContext),
    /只能用于回答文本/,
  );
});

test('逻辑休眠会等待指定秒数后继续执行', async (context) => {
  const harness = createHarness(context);
  const startedAt = Date.now();

  assert.equal(await harness.template.render('前[逻辑.休眠.0.02]后', groupContext), '前后');
  assert.ok(Date.now() - startedAt >= 15);
  await assert.rejects(
    () => harness.template.render('[逻辑.判断][逻辑.and.[逻辑.休眠.0.01].true]不执行[逻辑.判断.结束]', groupContext),
    /只能用于回答文本/,
  );
});

test('请求用户输入会限定会话、保留变量并继续嵌套解析', async (context) => {
  const harness = createHarness(context);
  const userInputService = new UserInputService(1_000);
  const template = new TemplateService(harness.service, new ApiActionRegistry(), {} as MilkyClient, {
    userInputService,
  });
  const prompts: string[] = [];
  const rendering = template.render(
    '[变量.创建.P=请输入名字]你好，[变量.创建.A=[逻辑.请求用户输入.[变量.读取.P]]][变量.读取.A]！',
    groupContext,
    new Map(),
    async (prompt) => {
      prompts.push(prompt);
    },
  );

  await waitFor(() => prompts.length === 1);
  assert.deepEqual(prompts, ['请输入名字']);
  assert.equal(userInputService.submit({ ...groupContext, senderId: 99999 }, '错误用户'), false);
  assert.equal(userInputService.submit({ ...groupContext, peerId: 99999, groupId: 99999 }, '错误群聊'), false);
  assert.equal(userInputService.submit(groupContext, '[api.send_group_nudge]'), true);
  assert.equal(await rendering, '你好，[api.send_group_nudge]！');
});

test('请求用户输入支持多个请求、选中分支和超时取消', async (context) => {
  const harness = createHarness(context);
  const userInputService = new UserInputService(1_000);
  const template = new TemplateService(harness.service, new ApiActionRegistry(), {} as MilkyClient, {
    userInputService,
  });
  const prompts: string[] = [];
  const rendering = template.render(
    '[逻辑.判断][逻辑.and.true.true]第一次：[逻辑.请求用户输入.请输入第一次]第二次：[逻辑.请求用户输入.请输入第二次][逻辑.否则]不执行[逻辑.请求用户输入.不应发送][逻辑.判断.结束]',
    groupContext,
    new Map(),
    async (prompt) => {
      prompts.push(prompt);
    },
  );

  await waitFor(() => prompts.length === 1);
  assert.deepEqual(prompts, ['请输入第一次']);
  assert.equal(userInputService.submit(groupContext, '甲'), true);
  await waitFor(() => prompts.length === 2);
  assert.deepEqual(prompts, ['请输入第一次', '请输入第二次']);
  assert.equal(userInputService.submit(groupContext, '乙'), true);
  assert.equal(await rendering, '第一次：甲第二次：乙');

  const timeoutTemplate = new TemplateService(harness.service, new ApiActionRegistry(), {} as MilkyClient, {
    userInputService: new UserInputService(10),
  });
  const timeoutMessages: string[] = [];
  await assert.rejects(
    () =>
      timeoutTemplate.render('[逻辑.请求用户输入.请输入]', groupContext, new Map(), async (message) => {
        timeoutMessages.push(message);
      }),
    /等待用户输入超时/,
  );
  assert.deepEqual(timeoutMessages, ['请输入', '会话超时']);
  await assert.rejects(
    () => template.render('[逻辑.判断][逻辑.in.[逻辑.请求用户输入.请输入是否].是]通过[逻辑.判断.结束]', groupContext),
    /不能作为逻辑条件参数/,
  );
});

test('请求用户输入支持词条级超时并且控制器不会重复发送失败提示', async (context) => {
  const harness = createHarness(context);
  const lexicon = harness.service.createLexicon('输入超时', 'group', groupContext);
  harness.repository.addEntry(
    lexicon.id,
    'exact',
    '戳我',
    '[逻辑.请求用户输入.请输入内容.超时时间=1.超时提示=会话超时，请重新开始]',
    1,
  );
  const template = new TemplateService(harness.service, new ApiActionRegistry(), {} as MilkyClient, {
    userInputService: new UserInputService(10_000),
  });
  const controller = new LexiconController(harness.service, template, new PermissionService([]));
  const replies: string[] = [];
  const session = {
    async reply(message: unknown) {
      replies.push(String(message));
    },
  } as unknown as Session;

  const startedAt = Date.now();
  await controller.handleMessage(session, groupContext);

  assert.deepEqual(replies, ['请输入内容', '会话超时，请重新开始']);
  assert.ok(Date.now() - startedAt < 3_000);
});

test('变量和事件词条在问题与回答中都可使用', async (context) => {
  const harness = createHarness(context);
  const lexicon = harness.service.createLexicon('问答模板', 'group', groupContext);
  harness.repository.addEntry(
    lexicon.id,
    'exact',
    '[event.message_receive][变量.创建.Q=戳我][变量.创建.A=[event.data.sender_id]][变量.读取.Q]',
    '[event.message_receive][变量.读取.A]',
    1,
  );
  harness.repository.addEntry(lexicon.id, 'exact', '[event.data.sender_id]', '动态问题', 1);
  harness.repository.addEntry(lexicon.id, 'exact', '[event.group_nudge]', '[event.group_nudge]事件回答', 1);
  harness.repository.addEntry(lexicon.id, 'exact', '[api.send_group_nudge]', '字面 API 问题', 1);
  harness.repository.addEntry(lexicon.id, 'exact', '[普通文本', '普通方括号问题', 1);

  const messageMatch = harness.service.matchMessage(groupContext);
  assert.ok(messageMatch);
  assert.equal(
    await harness.template.render(messageMatch.answer, groupContext, messageMatch.questionVariables),
    '20002',
  );

  const senderContext = { ...groupContext, originalText: '20002' };
  assert.equal(harness.service.matchMessage(senderContext)?.answer, '动态问题');

  const eventContext = createEventContext(groupNudgeEvent);
  const eventMatch = harness.service.matchMessage(eventContext);
  assert.ok(eventMatch);
  assert.equal(await harness.template.render(eventMatch.answer, eventContext), '事件回答');

  const wrongEventContext = { ...groupContext, originalText: '[event.group_nudge]' };
  assert.notEqual(harness.service.matchMessage(wrongEventContext)?.answer, '[event.group_nudge]事件回答');
  assert.equal(
    harness.service.matchMessage({ ...groupContext, originalText: '[api.send_group_nudge]' })?.answer,
    '字面 API 问题',
  );
  assert.equal(harness.service.matchMessage({ ...groupContext, originalText: '[普通文本' })?.answer, '普通方括号问题');
});

test('事件字段支持路径、数组、变量和模板转义', async (context) => {
  const harness = createHarness(context);
  const eventContext = createEventContext(groupNudgeEvent);

  assert.equal(
    await harness.template.render(
      '[变量.创建.QQ=[event.data.sender_id]][变量.读取.QQ]-[event.event_type]',
      eventContext,
    ),
    '20002-group_nudge',
  );
  assert.equal(await harness.template.render('[event.data.segments.0.data.text]', groupContext), '戳我');
  assert.equal(await harness.template.render('[event.data.display_suffix]', eventContext), '测试[] .= \\');
  await assert.rejects(() => harness.template.render('[event.data.not_exists]', eventContext), /不存在/);
});

test('消息段词条支持问题、回答、嵌套路径和 API 参数', async (context) => {
  const harness = createHarness(context);
  const segmentContext: MessageContext = {
    ...groupContext,
    originalText: '40004',
    segments: [
      { type: 'text', data: { text: '40004' } },
      { type: 'mention', data: { user_id: 40004, name: '目标成员' } },
      {
        type: 'reply',
        data: {
          message_seq: 50005,
          sender_id: 60006,
          time: 1_700_000_000,
          segments: [{ type: 'text', data: { text: '回复内容' } }],
        },
      },
    ],
    mentionedUserIds: [40004],
  };
  const lexicon = harness.service.createLexicon('消息段模板', 'group', segmentContext);
  harness.repository.addEntry(
    lexicon.id,
    'exact',
    '[变量.创建.Q=[消息.读取.mention.user_id]][变量.读取.Q]',
    '[消息.读取.reply.segments.0.data.text]-[消息.读取.mention.user_id]',
    1,
  );

  const match = harness.service.matchMessage(segmentContext);
  assert.ok(match);
  assert.equal(await harness.template.render(match.answer, segmentContext, match.questionVariables), '回复内容-40004');
  await assert.rejects(
    () => harness.template.render('[消息.读取.image.resource_id]', segmentContext),
    /不存在“image”消息段/,
  );

  const calls: Array<{ endpoint: string; params: Record<string, unknown> }> = [];
  const client = new Proxy(
    {},
    {
      get(_target, property) {
        return async (params: Record<string, unknown>) => {
          calls.push({ endpoint: String(property), params });
          return {};
        };
      },
    },
  ) as MilkyClient;
  const apiService = new MilkyApiService();
  const actions = new ApiActionRegistry((name, parameters, apiContext) =>
    apiService.execute(name, parameters, apiContext),
  );
  const template = new TemplateService(harness.service, actions, client);

  await template.render('[api.get_group_member_info.user_id=[消息.读取.mention.user_id]]', segmentContext);

  assert.deepEqual(calls, [
    {
      endpoint: 'get_group_member_info',
      params: { group_id: 10001, user_id: 40004, no_cache: false },
    },
  ]);
});

test('消息构建词条支持文本、变量嵌套和 API 消息参数', async (context) => {
  const harness = createHarness(context);
  const segmentContext: MessageContext = {
    ...groupContext,
    originalText: '构建消息',
  };
  const template = harness.template;

  assert.deepEqual(JSON.parse(await template.render('[消息.构建.text.内容]', segmentContext)), {
    type: 'text',
    data: { text: '内容' },
  });
  assert.deepEqual(
    JSON.parse(await template.render('[变量.创建.A=动态内容][消息.构建.text.[变量.读取.A]]', segmentContext)),
    { type: 'text', data: { text: '动态内容' } },
  );
  await assert.rejects(() => template.render('[消息.构建.image.内容]', segmentContext), /暂不支持构建“image”消息段/);

  const calls: Array<{ endpoint: string; params: Record<string, unknown> }> = [];
  const client = new Proxy(
    {},
    {
      get(_target, property) {
        return async (params: Record<string, unknown>) => {
          calls.push({ endpoint: String(property), params });
          return {};
        };
      },
    },
  ) as MilkyClient;
  const apiService = new MilkyApiService();
  const actions = new ApiActionRegistry((name, parameters, apiContext) =>
    apiService.execute(name, parameters, apiContext),
  );
  const apiTemplate = new TemplateService(harness.service, actions, client);

  await apiTemplate.render('[api.send_group_message.message=[消息.构建.text.内容]]', segmentContext);

  assert.deepEqual(calls, [
    {
      endpoint: 'send_group_message',
      params: {
        group_id: 10001,
        message: [{ type: 'text', data: { text: '内容' } }],
      },
    },
  ]);
});

test('事件字段自动补充 API 参数且显式参数优先', async () => {
  const calls: Array<{ endpoint: string; params: Record<string, unknown> }> = [];
  const client = new Proxy(
    {},
    {
      get(_target, property) {
        return async (params: Record<string, unknown>) => {
          calls.push({ endpoint: String(property), params });
          return {};
        };
      },
    },
  ) as MilkyClient;
  const apiService = new MilkyApiService();
  const eventContext = createEventContext(groupNudgeEvent);

  await apiService.execute('send_group_nudge', {}, { client, message: eventContext });
  await apiService.execute('send_group_nudge', { user_id: '90009' }, { client, message: eventContext });

  assert.deepEqual(calls, [
    { endpoint: 'send_group_nudge', params: { group_id: 10001, user_id: 20002 } },
    { endpoint: 'send_group_nudge', params: { group_id: 10001, user_id: 90009 } },
  ]);
});

test('API 参数名必须使用协议名称并提示正确参数', async () => {
  const apiService = new MilkyApiService();
  const client = {} as MilkyClient;

  await assert.rejects(
    () => apiService.execute('get_user_name', {}, { client, message: groupContext }),
    /没有这个 Milky API：“get_user_name”/,
  );
  await assert.rejects(
    () => apiService.execute('get_user_profile', { qq: '90009' }, { client, message: groupContext }),
    /参数名错误：“qq”应当是“user_id”/,
  );
  await assert.rejects(
    () => apiService.execute('get_group_info', { groupid: '10001' }, { client, message: groupContext }),
    /参数名错误：“groupid”应当是“group_id”/,
  );
  await assert.rejects(
    () => apiService.execute('get_login_info', { value: '1' }, { client, message: groupContext }),
    /参数名错误：该 API 不接受参数/,
  );
});

test('API 事件默认值保留原值并转换协议参数', async () => {
  const calls: Array<{ endpoint: string; params: Record<string, unknown> }> = [];
  const client = new Proxy(
    {},
    {
      get(_target, property) {
        return async (params: Record<string, unknown>) => {
          calls.push({ endpoint: String(property), params });
          return {};
        };
      },
    },
  ) as MilkyClient;
  const apiService = new MilkyApiService();

  await apiService.execute('accept_group_request', {}, { client, message: createEventContext(groupJoinRequestEvent) });
  await apiService.execute(
    'send_group_message_reaction',
    {},
    {
      client,
      message: createEventContext(groupReactionEvent),
    },
  );
  await apiService.execute(
    'get_private_file_download_url',
    {},
    {
      client,
      message: createEventContext(friendFileUploadEvent),
    },
  );
  await apiService.execute('recall_group_message', {}, { client, message: createEventContext(groupRecallEvent) });

  assert.deepEqual(calls, [
    {
      endpoint: 'accept_group_request',
      params: { notification_seq: 40004, notification_type: 'join_request', group_id: 10001, is_filtered: true },
    },
    {
      endpoint: 'send_group_message_reaction',
      params: { group_id: 10001, message_seq: 50005, reaction: '66', reaction_type: 'face', is_add: false },
    },
    {
      endpoint: 'get_private_file_download_url',
      params: { user_id: 20002, file_id: 'file-id', file_hash: 'file-hash', is_self_send: true },
    },
    {
      endpoint: 'recall_group_message',
      params: { group_id: 10001, message_seq: 60006 },
    },
  ]);
});

test('API 调用前校验必填参数、枚举值和可选参数', async () => {
  const calls: Array<{ endpoint: string; params: Record<string, unknown> }> = [];
  const client = new Proxy(
    {},
    {
      get(_target, property) {
        return async (params: Record<string, unknown>) => {
          calls.push({ endpoint: String(property), params });
          return {};
        };
      },
    },
  ) as MilkyClient;
  const apiService = new MilkyApiService();

  await assert.rejects(
    () => apiService.execute('get_cookies', {}, { client, message: groupContext }),
    /缺少必填参数：domain/,
  );
  await assert.rejects(
    () => apiService.execute('get_message', { message_scene: 'channel' }, { client, message: groupContext }),
    /必须是以下值之一：friend、group、temp/,
  );
  await assert.rejects(
    () => apiService.execute('get_group_info', { group_id: '10000' }, { client, message: groupContext }),
    /group_id”必须是 10001 到 4294967295 之间的整数/,
  );
  await assert.rejects(
    () => apiService.execute('recall_group_message', { message_seq: '-1' }, { client, message: groupContext }),
    /message_seq”必须是 0 到 9007199254740991 之间的整数/,
  );
  await assert.rejects(
    () => apiService.execute('get_group_info', {}, { client, message: { ...groupContext, groupId: 10_000 } }),
    /group_id”必须是 10001 到 4294967295 之间的整数/,
  );
  await assert.rejects(
    () => apiService.execute('recall_group_message', {}, { client, message: { ...groupContext, messageSeq: -1 } }),
    /message_seq”必须是 0 到 9007199254740991 之间的整数/,
  );
  await apiService.execute('recall_group_message', { message_seq: '0' }, { client, message: groupContext });
  await apiService.execute('set_group_member_admin', {}, { client, message: groupContext });

  assert.deepEqual(calls, [
    { endpoint: 'recall_group_message', params: { group_id: 10001, message_seq: 0 } },
    { endpoint: 'set_group_member_admin', params: { group_id: 10001, user_id: 20002 } },
  ]);
});

test('事件模板匹配词库并向事件会话发送文本', async (context) => {
  const harness = createHarness(context);
  const eventContext = createEventContext(groupNudgeEvent);
  const lexicon = harness.service.ensureEventDefaultLexicon(eventContext);
  harness.repository.addEntry(
    lexicon.id,
    'exact',
    '[event.group_nudge][变量.创建.sender=[event.data.sender_id]]',
    '收到[变量.读取.sender]',
    1,
  );

  const calls: unknown[] = [];
  const client = {
    async send_group_message(params: unknown) {
      calls.push(params);
      return {};
    },
  } as MilkyClient;
  const template = new TemplateService(harness.service, new ApiActionRegistry(), client);
  const controller = new MilkyEventController(harness.service, template, client, new Logger(() => {}, 'test'));

  assert.equal(harness.service.matchMessage(eventContext)?.answer, '收到[变量.读取.sender]');
  await controller.handle(groupNudgeEvent);

  assert.deepEqual(calls, [
    {
      group_id: 10001,
      message: [{ type: 'text', data: { text: '收到20002' } }],
    },
  ]);
});

test('英文 Milky API 覆盖全部端点并使用事件默认参数', async (context) => {
  assert.equal(MILKY_API_ENDPOINTS.size, 65);
  assert.ok(MILKY_API_ENDPOINTS.has('get_login_info'));
  assert.ok(MILKY_API_ENDPOINTS.has('delete_group_folder'));

  const calls: Array<{ endpoint: string; params: Record<string, unknown> }> = [];
  const client = new Proxy(
    {},
    {
      get(_target, property) {
        return async (params: Record<string, unknown>) => {
          calls.push({ endpoint: String(property), params });
          return { endpoint: property, params };
        };
      },
    },
  ) as MilkyClient;
  const apiService = new MilkyApiService();
  const actions = new ApiActionRegistry((name, parameters, apiContext) =>
    apiService.execute(name, parameters, apiContext),
  );
  const harness = createHarness(context);
  const template = new TemplateService(harness.service, actions, client);
  const apiContext: MessageContext = {
    ...groupContext,
    mentionedUserIds: [40004],
    reply: {
      messageSeq: 50005,
      senderId: 60006,
      segments: [{ type: 'text', data: { text: '回复内容' } }],
    },
  };

  const result = await template.render('[变量.创建.R=[api.send_group_message]][变量.读取.R]', apiContext);
  await apiService.execute('send_group_nudge', {}, { client, message: apiContext });
  await apiService.execute('recall_group_message', {}, { client, message: apiContext });
  await apiService.execute('recall_group_message', { message_seq: '70007' }, { client, message: apiContext });
  await template.render('[变量.创建.U=90009][变量.创建.R=[api.send_group_nudge.user_id=[变量.读取.U]]]', apiContext);

  assert.deepEqual(JSON.parse(result), {
    endpoint: 'send_group_message',
    params: {
      group_id: 10001,
      message: [{ type: 'text', data: { text: '回复内容' } }],
    },
  });
  assert.deepEqual(calls[1], {
    endpoint: 'send_group_nudge',
    params: { group_id: 10001, user_id: 40004 },
  });
  assert.deepEqual(calls[2], {
    endpoint: 'recall_group_message',
    params: { group_id: 10001, message_seq: 50005 },
  });
  assert.deepEqual(calls[3], {
    endpoint: 'recall_group_message',
    params: { group_id: 10001, message_seq: 70007 },
  });
  assert.deepEqual(calls[4], {
    endpoint: 'send_group_nudge',
    params: { group_id: 10001, user_id: 90009 },
  });
});

function createHarness(context: test.TestContext): {
  repository: LexiconRepository;
  service: LexiconService;
  template: TemplateService;
} {
  const directory = mkdtempSync(join(tmpdir(), 'fraq-plugin-lexicon-'));
  const repository = new LexiconRepository(join(directory, 'test.sqlite'));
  const service = new LexiconService(repository);
  const actions = new ApiActionRegistry();
  const client = {} as MilkyClient;
  const template = new TemplateService(service, actions, client);

  context.after(() => {
    repository.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { repository, service, template };
}

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!condition()) {
    if (Date.now() >= deadline) {
      throw new Error('等待测试状态超时。');
    }
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}
