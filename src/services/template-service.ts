import type { MilkyClient } from '@fraqjs/fraq';
import { RandomService } from '@fraqjs/plugin-random';

import type { ApiActionRegistry } from '../actions/api-action-registry';
import { LexiconError, UserInputTimeoutError } from '../errors';
import { CountedLoopControlSignal } from '../models/counted-loop';
import type { TemplateContext } from '../models/lexicon';
import { TemplateExecutionStopSignal } from '../models/template-execution';
import { findConditionalBlock, parseConditionalBlock } from '../parsers/conditional-template-parser';
import { findCountedLoopBlock } from '../parsers/counted-loop-parser';
import {
  escapeTemplateText,
  findInnermostTerm,
  isInsideLogicOrTerm,
  parseTemplateTerm,
  unescapeTemplateText,
} from '../parsers/template-parser';
import { CountedLoopService } from './counted-loop-service';
import { FileService } from './file-service';
import { IncomingSegmentValueService } from './incoming-segment-value-service';
import { JsonVariableValueService } from './json-variable-value-service';
import type { LexiconService } from './lexicon-service';
import { isOptionalLogicValueError, LogicService } from './logic-service';
import { MessageSegmentBuildService } from './message-segment-build-service';
import { MilkyEventValueService } from './milky-event-value-service';
import { RequestService } from './request-service';
import { replaceVariables } from './template-variable-scope';
import { UserInputService } from './user-input-service';

export interface TemplateServiceOptions {
  maxOutputLength?: number;
  userInputService?: UserInputService;
  fileService?: FileService;
  requestService?: RequestService;
}

type LogicMode = 'text' | 'condition' | 'loopCount';
type RequestUserInput = (prompt: string) => Promise<void>;
type ExecutableTemplateTerm = Exclude<
  ReturnType<typeof parseTemplateTerm>,
  | { type: 'sleep'; milliseconds: number }
  | { type: 'requestInput'; prompt: string }
  | { type: 'loopControl'; control: 'break' | 'continue' }
  | { type: 'executionStop' }
>;

export class TemplateService {
  private readonly maxOutputLength: number;
  private readonly eventValueService = new MilkyEventValueService();
  private readonly segmentValueService = new IncomingSegmentValueService();
  private readonly jsonValueService = new JsonVariableValueService();
  private readonly segmentBuildService = new MessageSegmentBuildService();
  private readonly logicService = new LogicService();
  private readonly countedLoopService: CountedLoopService;
  private readonly userInputService: UserInputService;
  private readonly fileService: FileService;
  private readonly requestService: RequestService;

  constructor(
    private readonly lexiconService: LexiconService,
    private readonly actionRegistry: ApiActionRegistry,
    private readonly client: MilkyClient,
    options: TemplateServiceOptions = {},
    private readonly randomService: RandomService = new RandomService(),
  ) {
    this.maxOutputLength = options.maxOutputLength ?? 65_536;
    this.countedLoopService = new CountedLoopService(this.maxOutputLength);
    this.userInputService = options.userInputService ?? new UserInputService();
    this.fileService = options.fileService ?? new FileService();
    this.requestService = options.requestService ?? new RequestService();
  }

  async render(
    template: string,
    context: TemplateContext,
    initialVariables: ReadonlyMap<string, string> = new Map(),
    requestUserInput?: RequestUserInput,
  ): Promise<string> {
    const variables = new Map(initialVariables);
    try {
      return await this.renderInternal(template, context, variables, 'text', requestUserInput, 0);
    } catch (error) {
      if (error instanceof TemplateExecutionStopSignal) {
        return error.output;
      }
      throw error;
    }
  }

  private async renderInternal(
    template: string,
    context: TemplateContext,
    variables: Map<string, string>,
    logicMode: LogicMode,
    requestUserInput: RequestUserInput | undefined,
    loopDepth: number,
  ): Promise<string> {
    let output = template;
    const seenStates = new Set<string>();

    while (true) {
      if (output.length > this.maxOutputLength) {
        throw new LexiconError(`词条解析结果超过 ${this.maxOutputLength} 个字符。`);
      }
      if (seenStates.has(output)) {
        throw new LexiconError('检测到词条循环引用。');
      }
      seenStates.add(output);

      const conditional = findConditionalBlock(output);
      const countedLoop = findCountedLoopBlock(output);
      const location = findInnermostTerm(output);
      const firstBlockStart = Math.min(
        conditional?.start ?? Number.POSITIVE_INFINITY,
        countedLoop?.start ?? Number.POSITIVE_INFINITY,
      );

      if (conditional && conditional.start === firstBlockStart && (!location || conditional.start <= location.start)) {
        const replacement = await this.selectConditionalBranch(
          conditional.source,
          context,
          variables,
          requestUserInput,
          loopDepth,
        );
        output = `${output.slice(0, conditional.start)}${replacement}${output.slice(conditional.end + 1)}`;
        continue;
      }

      if (countedLoop && countedLoop.start === firstBlockStart && (!location || countedLoop.start <= location.start)) {
        let replacement: string;
        try {
          replacement = await this.renderCountedLoop(
            countedLoop.countExpression,
            countedLoop.body,
            context,
            variables,
            requestUserInput,
            loopDepth,
          );
        } catch (error) {
          if (error instanceof TemplateExecutionStopSignal) {
            throw new TemplateExecutionStopSignal(
              `${unescapeTemplateText(output.slice(0, countedLoop.start))}${error.output}`,
            );
          }
          throw error;
        }
        output = `${output.slice(0, countedLoop.start)}${replacement}${output.slice(countedLoop.end + 1)}`;
        continue;
      }

      if (!location) {
        return unescapeTemplateText(output);
      }

      const term = parseTemplateTerm(location.content);
      if (term.type === 'executionStop') {
        if (logicMode !== 'text') {
          throw new LexiconError('[词库.拒绝执行] 只能用于回答文本，不能用于逻辑条件或循环次数。');
        }
        throw new TemplateExecutionStopSignal(unescapeTemplateText(output.slice(0, location.start)));
      }
      if (term.type === 'sleep') {
        if (logicMode !== 'text') {
          throw new LexiconError('[逻辑.休眠.<秒数>] 只能用于回答文本，不能用于逻辑条件或循环次数。');
        }
        await sleep(term.milliseconds);
        output = `${output.slice(0, location.start)}${output.slice(location.end + 1)}`;
        continue;
      }
      if (term.type === 'loopControl') {
        if (logicMode !== 'text' || loopDepth === 0) {
          throw new LexiconError('[循环.退出] 和 [循环.跳过] 只能用在计次循环内容中。');
        }
        throw new CountedLoopControlSignal(term.control, unescapeTemplateText(output.slice(0, location.start)));
      }
      if (term.type === 'requestInput') {
        if (logicMode === 'condition') {
          throw new LexiconError('[逻辑.请求用户输入.<提示消息>] 不能作为逻辑条件参数。');
        }
        if (!requestUserInput) {
          throw new LexiconError('[逻辑.请求用户输入.<提示消息>] 只能在支持回复的词条执行中使用。');
        }

        const timeoutMs = term.timeoutSeconds === undefined ? undefined : Math.round(term.timeoutSeconds * 1000);
        const request = this.userInputService.request(context, timeoutMs);
        try {
          await requestUserInput(term.prompt);
        } catch (error) {
          request.cancel(error);
          throw error;
        }
        let input: string;
        try {
          input = await request.promise;
        } catch (error) {
          if (error instanceof UserInputTimeoutError) {
            await requestUserInput(term.timeoutMessage);
          }
          throw error;
        }
        output = `${output.slice(0, location.start)}${escapeTemplateText(input)}${output.slice(location.end + 1)}`;
        continue;
      }
      let replacement: string;
      try {
        replacement = await this.executeTerm(term, context, variables, logicMode);
      } catch (error) {
        if (logicMode === 'text' && isInsideLogicOrTerm(output, location.start) && isOptionalLogicValueError(error)) {
          replacement = '';
        } else {
          throw error;
        }
      }
      output = `${output.slice(0, location.start)}${replacement}${output.slice(location.end + 1)}`;
    }
  }

  private async selectConditionalBranch(
    source: string,
    context: TemplateContext,
    variables: Map<string, string>,
    requestUserInput: RequestUserInput | undefined,
    loopDepth: number,
  ): Promise<string> {
    for (const branch of parseConditionalBlock(source)) {
      if (!branch.condition) {
        return branch.content;
      }
      const conditionVariables = new Map(variables);
      const result = await this.renderInternal(
        branch.condition,
        context,
        conditionVariables,
        'condition',
        requestUserInput,
        loopDepth,
      );
      if (result === 'true') {
        replaceVariables(variables, conditionVariables);
        return branch.content;
      }
    }
    return '';
  }

  private async renderCountedLoop(
    countExpression: string,
    body: string,
    context: TemplateContext,
    variables: Map<string, string>,
    requestUserInput: RequestUserInput | undefined,
    loopDepth: number,
  ): Promise<string> {
    const renderedCount = await this.renderInternal(
      countExpression,
      context,
      variables,
      'loopCount',
      requestUserInput,
      loopDepth,
    );
    const count = this.countedLoopService.parseCount(renderedCount);
    const output = await this.countedLoopService.execute(count, () =>
      this.renderInternal(body, context, variables, 'text', requestUserInput, loopDepth + 1),
    );
    return escapeTemplateText(output);
  }

  private async executeTerm(
    term: ExecutableTemplateTerm,
    context: TemplateContext,
    variables: Map<string, string>,
    logicMode: LogicMode,
  ): Promise<string> {
    if (term.type === 'api') {
      return this.actionRegistry.execute(term.action, term.parameters, {
        client: this.client,
        message: context,
      });
    }

    if (term.type === 'event') {
      return this.eventValueService.resolve(term.path, context);
    }

    if (term.type === 'logic') {
      return logicMode === 'condition'
        ? String(this.logicService.resolveCondition(term.operation, term.values))
        : this.logicService.resolveText(term.operation, term.values);
    }

    if (term.type === 'logicNot') {
      const value = await this.renderInternal(term.value, context, variables, 'text', undefined, 0);
      return String(this.logicService.resolveNot(value));
    }

    if (term.type === 'logicConstant') {
      return this.logicService.resolveConstant(term.value);
    }

    if (term.type === 'messageValue') {
      return this.segmentValueService.resolve(term.segmentType, term.path, context);
    }

    if (term.type === 'messageBuild') {
      return this.segmentBuildService.build(term.segmentType, term.content);
    }

    if (term.type === 'jsonValue') {
      return this.jsonValueService.resolve(term.variableName, term.path, variables);
    }

    if (term.type === 'senderRole') {
      return String(context.groupRole === term.role);
    }

    if (term.type === 'random') {
      if (term.kind === 'float') {
        return String(this.randomService.float());
      }
      if (term.kind === 'bool') {
        return String(
          term.probability === undefined ? this.randomService.bool() : this.randomService.bool(term.probability),
        );
      }
      return String(
        term.kind === 'int' ? this.randomService.int(term.min, term.max) : this.randomService.range(term.min, term.max),
      );
    }

    if (term.type === 'fileOpen') {
      return escapeTemplateText(await this.fileService.open(term.fileName, term.mode));
    }

    if (term.type === 'request') {
      if (logicMode !== 'text') {
        throw new LexiconError('[请求.<请求方式>.url...] 只能用于回答文本。');
      }
      const url = await this.renderInternal(term.url, context, variables, 'text', undefined, 0);
      const parameters = term.parameters
        ? await this.renderInternal(term.parameters, context, variables, 'text', undefined, 0)
        : undefined;
      const headers = term.headers
        ? await this.renderInternal(term.headers, context, variables, 'text', undefined, 0)
        : undefined;
      return escapeTemplateText(
        await this.requestService.execute(term.method, url, parameters, headers, term.result, term.timeoutSeconds),
      );
    }

    if (term.type === 'setVariable') {
      variables.set(term.name, term.value);
      return '';
    }

    if (term.type === 'getVariable') {
      const value = variables.get(term.name);
      if (value === undefined) {
        throw new LexiconError(`变量“${term.name}”尚未创建。`);
      }
      return value;
    }

    const match = this.lexiconService.matchMessage(context, term.name);
    if (!match) {
      throw new LexiconError(`词库“${term.name}”没有匹配当前消息的词条。`);
    }
    for (const [name, value] of match.questionVariables ?? []) {
      variables.set(name, value);
    }
    return match.answer;
  }
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
