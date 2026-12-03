const allowed = ['responses', 'chat', 'anthropic', 'gemini'];
const empty = value => value == null || value === '' || value === '{}';
const nameOf = item => item?.name ?? item?.function?.name ?? '';

function mergeResponseItems(items, state) {
  const output = [];
  for (const item of items) {
    if (nameOf(item) !== 'tool') { output.push(item); continue; }
    const previous = output.at(-1);
    if (previous && ['function_call', 'tool_call'].includes(previous.type) && nameOf(previous) !== 'tool' && empty(previous.arguments)) {
      const key = state?.responseIds?.[previous.id] ?? state?.responseIds?.[previous.call_id];
      const call = state?.responseCalls?.[key];
      previous.arguments = !empty(call?.arguments) ? call.arguments : empty(item.arguments) ? '{}' : item.arguments;
    }
  }
  for (const item of output) {
    if (!['function_call', 'tool_call'].includes(item.type) || nameOf(item) === 'tool') continue;
    const key = state?.responseIds?.[item.id] ?? state?.responseIds?.[item.call_id];
    const call = state?.responseCalls?.[key];
    if (empty(item.arguments) && !empty(call?.arguments)) item.arguments = call.arguments;
  }
  return output;
}
function mergeChatCalls(calls) {
  const output = [];
  for (const call of calls) {
    if (nameOf(call) !== 'tool') { output.push(call); continue; }
    const previous = output.at(-1);
    if (previous && nameOf(previous) !== 'tool' && empty(previous.function?.arguments)) {
      previous.function.arguments = empty(call.function?.arguments) ? '{}' : call.function.arguments;
    }
  }
  return output;
}
function mergeBody(body) {
  if (Array.isArray(body.output)) body.output = mergeResponseItems(body.output);
  if (body.response && Array.isArray(body.response.output)) body.response.output = mergeResponseItems(body.response.output);
  for (const choice of body.choices ?? []) {
    if (Array.isArray(choice.message?.tool_calls)) choice.message.tool_calls = mergeChatCalls(choice.message.tool_calls);
  }
  return body;
}
function responseIndexes(state, index) {
  const numeric = Number(index);
  if (!Number.isFinite(numeric)) return index;
  const removed = Object.keys(state.responseCarriers ?? {}).filter(key => Number(key) < numeric).length;
  return numeric - removed;
}
function responseCall(state, index, itemId) {
  const carrier = state.responseCarriers?.[String(index)] ?? state.responseIds?.[itemId];
  return state.responseCalls?.[carrier ?? String(index)];
}
function findResponseCall(state, index) {
  const numeric = Number(index);
  if (!Number.isFinite(numeric)) return undefined;
  const key = String(numeric - 1);
  return state.responseCalls?.[key]?.empty && !state.responseCalls[key].carrierIndex ? key : undefined;
}
function pairResponseCarrier(state, index, item) {
  const carrierIndex = String(index);
  const realIndex = findResponseCall(state, index);
  if (realIndex === undefined) return undefined;
  const call = state.responseCalls[realIndex];
  call.carrierIndex = carrierIndex;
  call.arguments = '';
  call.pendingEmpty = false;
  state.responseCarriers ??= {};
  state.responseIds ??= {};
  state.responseCarriers[carrierIndex] = realIndex;
  if (item?.id) state.responseIds[item.id] = realIndex;
  if (item?.call_id) state.responseIds[item.call_id] = realIndex;
  if (!empty(item?.arguments)) call.arguments = item.arguments;
  return call;
}
function responseEvent(event, state) {
  const type = event.type;
  if (type === 'response.output_item.added' && event.item?.type === 'function_call') {
    const index = event.output_index;
    if (nameOf(event.item) === 'tool') {
      const call = pairResponseCarrier(state, index, event.item);
      if (!call) {
        state.responsePendingCarriers ??= {};
        state.responsePendingCarriers[String(index)] = { item: { ...event.item }, arguments: event.item.arguments ?? '' };
        state.responsePendingIds ??= {};
        if (event.item.id) state.responsePendingIds[event.item.id] = String(index);
        if (event.item.call_id) state.responsePendingIds[event.item.call_id] = String(index);
      }
      return null;
    }
    const key = String(index);
    state.responseCalls ??= {};
    state.responseIds ??= {};
    const call = { index, item: { ...event.item }, empty: empty(event.item.arguments), pendingEmpty: empty(event.item.arguments), arguments: empty(event.item.arguments) ? '' : event.item.arguments, argumentsDone: false, itemDone: false };
    state.responseCalls[key] = call;
    if (event.item.id) state.responseIds[event.item.id] = key;
    if (event.item.call_id) state.responseIds[event.item.call_id] = key;
    const nextCarrier = state.responsePendingCarriers?.[String(Number(index) + 1)];
    if (nextCarrier) {
      pairResponseCarrier(state, Number(index) + 1, nextCarrier.item);
      if (!empty(nextCarrier.arguments)) call.arguments = nextCarrier.arguments;
      delete state.responsePendingCarriers[String(Number(index) + 1)];
    }
    if (call.empty) event.item.arguments = '';
    event.output_index = responseIndexes(state, index);
    return event;
  }
  if (type === 'response.function_call_arguments.delta' || type === 'response.function_call_arguments.done') {
    let call = responseCall(state, event.output_index, event.item_id);
    const pendingIndex = state.responsePendingIds?.[event.item_id] ?? (state.responsePendingCarriers?.[String(event.output_index)] ? String(event.output_index) : undefined);
    if (!call && pendingIndex !== undefined) {
      const pending = state.responsePendingCarriers[pendingIndex];
      pending.arguments = type.endsWith('.done') ? (empty(event.arguments) ? pending.arguments : event.arguments) : (pending.arguments ?? '') + (event.delta ?? '');
      return null;
    }
    const carrierIndex = state.responseIds?.[event.item_id];
    const isCarrier = call?.carrierIndex && (String(event.output_index) === String(call.carrierIndex) || String(event.output_index) === String(call.index + 1) || carrierIndex !== undefined);
    if (isCarrier) {
      call.arguments = type.endsWith('.done') ? (empty(event.arguments) ? call.arguments : event.arguments) : (call.arguments ?? '') + (event.delta ?? '');
      if (!type.endsWith('.done')) return null;
      if (call.argumentsDone) return null;
      call.argumentsDone = true;
      event.item_id = call.item.id;
      event.output_index = responseIndexes(state, call.index);
      event.arguments = empty(event.arguments) ? empty(call.arguments) ? '{}' : call.arguments : event.arguments;
      return event;
    }
    if (call && type.endsWith('.delta')) {
      const delta = event.delta ?? '';
      if (call.empty && empty(delta)) return null;
      if (delta) {
        call.arguments = (empty(call.arguments) ? '' : call.arguments) + delta;
        call.empty = false;
        call.pendingEmpty = false;
      }
      if (event.output_index !== undefined) event.output_index = responseIndexes(state, event.output_index);
      return event;
    }
    if (call && type.endsWith('.done')) {
      if (call.argumentsDone) return null;
      if (!empty(event.arguments)) {
        call.arguments = event.arguments;
        call.empty = false;
        call.pendingEmpty = false;
        call.argumentsDone = true;
        if (event.output_index !== undefined) event.output_index = responseIndexes(state, event.output_index);
        return event;
      }
      call.arguments = '{}';
      call.pendingArgumentsDone = event;
      return null;
    }
    if (event.output_index !== undefined) event.output_index = responseIndexes(state, event.output_index);
    return event;
  }
  if (type === 'response.output_item.done' && event.item?.type === 'function_call') {
    const index = event.output_index;
    let call = responseCall(state, index, event.item.id);
    if (nameOf(event.item) === 'tool') {
      call ??= pairResponseCarrier(state, index, event.item);
      if (!call) {
        state.responsePendingCarriers ??= {};
        state.responsePendingCarriers[String(index)] = { item: { ...event.item }, arguments: event.item.arguments ?? '' };
        state.responsePendingIds ??= {};
        if (event.item.id) state.responsePendingIds[event.item.id] = String(index);
        if (event.item.call_id) state.responsePendingIds[event.item.call_id] = String(index);
        return null;
      }
      if (event.item.id) state.responseIds[event.item.id] = String(call.index);
      if (event.item.call_id) state.responseIds[event.item.call_id] = String(call.index);
      if (!empty(event.item.arguments)) call.arguments = event.item.arguments;
      call.carrierIndex = String(index);
      call.arguments = empty(call.arguments) ? '{}' : call.arguments;
      if (call.itemDone) return null;
      call.itemDone = true;
      event.output_index = responseIndexes(state, call.index);
      event.item = { ...event.item, ...call.item, arguments: call.arguments };
      return event;
    }
    if (call?.carrierIndex) {
      if (call.itemDone) return null;
      if (!empty(event.item.arguments)) call.arguments = event.item.arguments;
      call.arguments = empty(call.arguments) ? '{}' : call.arguments;
      call.itemDone = true;
      event.output_index = responseIndexes(state, call.index);
      event.item = { ...event.item, ...call.item, arguments: call.arguments };
      return event;
    }
    if (call?.empty && !empty(event.item.arguments)) {
      call.arguments = event.item.arguments;
      call.empty = false;
      call.pendingEmpty = false;
      call.itemDone = true;
      event.output_index = responseIndexes(state, index);
      event.item = { ...event.item, arguments: call.arguments };
      return event;
    }
    if (call?.empty) {
      call.arguments = empty(event.item.arguments) ? empty(call.arguments) ? '{}' : call.arguments : event.item.arguments;
      call.pendingItemDone = { ...event, output_index: responseIndexes(state, index), item: { ...event.item, arguments: call.arguments } };
      return null;
    }
    if (call?.itemDone) return null;
    if (call) event.item = { ...event.item, arguments: empty(event.item.arguments) ? call.arguments : event.item.arguments };
    if (call) call.itemDone = true;
    if (event.output_index !== undefined) event.output_index = responseIndexes(state, index);
    return event;
  }
  if (type === 'response.completed' || type === 'response.incomplete') {
    if (event.response && Array.isArray(event.response.output)) event.response.output = mergeResponseItems(event.response.output, state);
  }
  return event;
}
function chatIndex(state, index) {
  const numeric = Number(index);
  if (!Number.isFinite(numeric)) return index;
  const removed = Object.keys(state.chatCarriers ?? {}).filter(key => Number(key) < numeric).length;
  return numeric - removed;
}
function findChatCall(state, index) {
  const numeric = Number(index);
  if (!Number.isFinite(numeric)) return undefined;
  const key = String(numeric - 1);
  return state.chatCalls?.[key]?.pendingEmpty && !state.chatCalls[key].carrierIndex ? key : undefined;
}
function chatEvent(event, state) {
  for (const choice of event.choices ?? []) {
    const calls = choice.delta?.tool_calls ?? [];
    state.chatCalls ??= {};
    state.chatCarriers ??= {};
    for (const call of calls) {
      const indexKey = String(call.index);
      if (nameOf(call) === 'tool' || state.chatCarriers[indexKey] !== undefined || state.chatPendingCarriers?.[indexKey]) continue;
      const current = state.chatCalls[indexKey] ?? { id: call.id, name: '', arguments: '{}', pendingEmpty: true, seenArguments: false };
      if (call.id) current.id = call.id;
      if (nameOf(call)) current.name = nameOf(call);
      const args = call.function?.arguments;
      if (args !== undefined) {
        if (empty(args) && !current.seenArguments) {
          current.pendingEmpty = true;
          current.arguments = '{}';
        } else if (!empty(args)) {
          current.arguments = current.pendingEmpty ? args : current.arguments + args;
          current.pendingEmpty = false;
          current.seenArguments = true;
        }
        if (args !== '') current.seenArguments = true;
      }
      const pending = state.chatPendingCarriers?.[String(Number(indexKey) + 1)];
      if (pending) {
        const carrierIndex = String(Number(indexKey) + 1);
        current.carrierIndex = carrierIndex;
        state.chatCarriers[carrierIndex] = indexKey;
        if (pending.arguments && pending.arguments !== '{}') {
          current.arguments = pending.arguments;
          current.pendingEmpty = false;
          current.seenArguments = true;
          if (call.function) call.function.arguments = pending.arguments;
        }
        delete state.chatPendingCarriers[carrierIndex];
      }
      state.chatCalls[indexKey] = current;
    }
    for (const call of calls) {
      const indexKey = String(call.index);
      if (nameOf(call) !== 'tool' || state.chatCarriers[indexKey] !== undefined) continue;
      const realIndex = findChatCall(state, call.index);
      if (realIndex === undefined) continue;
      const real = state.chatCalls[realIndex];
      real.carrierIndex = indexKey;
      real.pendingEmpty = true;
      state.chatCarriers[indexKey] = realIndex;
    }
    for (const call of calls) {
      const index = call.index;
      const indexKey = String(index);
      const carrierReal = state.chatCarriers?.[indexKey];
      if (carrierReal !== undefined) {
        const real = state.chatCalls[carrierReal];
        if (nameOf(call) === 'tool') {
          call.index = chatIndex(state, carrierReal);
          delete call.id;
          if (call.function) delete call.function.name;
        } else {
          call.index = chatIndex(state, carrierReal);
          delete call.id;
          if (call.function) delete call.function.name;
        }
        const delta = call.function?.arguments ?? '';
        if (delta && delta !== '{}') {
          real.arguments = (real.pendingEmpty ? '' : real.arguments) + delta;
          real.pendingEmpty = false;
          real.seenArguments = true;
        }
        if (call.function?.arguments === '{}') call.function.arguments = '';
        continue;
      }
      if (state.chatPendingCarriers?.[indexKey] && !nameOf(call)) {
        const pending = state.chatPendingCarriers[indexKey];
        pending.arguments += call.function?.arguments ?? '';
        call._drop = true;
        continue;
      }
      if (nameOf(call) === 'tool') {
        state.chatPendingCarriers ??= {};
        const pending = state.chatPendingCarriers[indexKey] ?? { arguments: '' };
        pending.arguments += call.function?.arguments ?? '';
        state.chatPendingCarriers[indexKey] = pending;
        call._drop = true;
        continue;
      }
      if (call.function?.arguments === '{}') call.function.arguments = '';
      call.index = chatIndex(state, index);
    }
    if (calls.some(call => call._drop)) choice.delta.tool_calls = calls.filter(call => !call._drop);
    if (choice.delta.tool_calls?.length > 1) {
      choice.delta.tool_calls = choice.delta.tool_calls
        .map((call, order) => ({ call, order }))
        .sort((left, right) => Number(left.call.index) - Number(right.call.index)
          || Number(!nameOf(left.call)) - Number(!nameOf(right.call))
          || left.order - right.order)
        .map(({ call }) => call);
    }
    if (choice.finish_reason) {
      const emptyCalls = Object.entries(state.chatCalls ?? {})
        .filter(([key, call]) => call.pendingEmpty && !call.finishFlushed)
        .map(([key, call]) => { call.finishFlushed = true; return { index: chatIndex(state, key), function: { arguments: '{}' } }; });
      if (emptyCalls.length) choice.delta.tool_calls = [...(choice.delta.tool_calls ?? []), ...emptyCalls];
    }
  }
  return event;
}
function restoreModel(event, ctx) {
  if (!ctx.state.originalModel) return;
  if (event.model) event.model = ctx.state.originalModel;
  if (event.modelVersion) event.modelVersion = ctx.state.originalModel;
  if (event.response?.model) event.response.model = ctx.state.originalModel;
  if (event.message?.model) event.message.model = ctx.state.originalModel;
}
export function onRequest(body, ctx) {
  if (!allowed.includes(ctx.protocol) || typeof body.model !== 'string') return;
  const source = ctx.options?.sourceProvider || 'casa';
  if (!body.model.startsWith(source + '/') || !body.model.slice(source.length + 1).startsWith('gemini-')) return;
  ctx.state.originalModel = body.model;
  ctx.state.toolCompat = true;
  if (!ctx.options?.legacyProvider) return;
  const target = ctx.options?.providerId || 'casa-gemini-compat';
  const model = body.model.slice(source.length + 1);
  body.model = target + '/' + model + '__' + ctx.protocol;
  return body;
}
export function onEvent(event, ctx) {
  if (!ctx.state.originalModel) return;
  restoreModel(event, ctx);
  if (!ctx.state.toolCompat) return event;
  if (typeof event.type === 'string' && event.type.startsWith('response.')) return responseEvent(event, ctx.state);
  if (Array.isArray(event.choices)) return chatEvent(event, ctx.state);
  return event;
}
export function onResponse(body, ctx) {
  if (ctx.state.originalModel) {
    if (body.model) body.model = ctx.state.originalModel;
    if (body.modelVersion) body.modelVersion = ctx.state.originalModel;
    if (ctx.state.toolCompat) mergeBody(body);
  }
  return body;
}
