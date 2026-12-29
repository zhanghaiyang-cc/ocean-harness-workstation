/**
 * Turn-failure text: classify and humanize the provider messages that reach us
 * through ACP. The relay in front of a vendor may wrap the vendor's own words
 * (`Internal error: turn failed: ...`), so match on the payload, not the prefix.
 *
 * Pure functions only: both processes can import this and tests need no runtime.
 */

const MODERATION_PATTERN = /inappropriate content|(?:input|output)(?: text)? data may contain|data_inspection_failed/i
const INPUT_MODERATION_PATTERN = /\binput(?: text)? data may contain\b/i
const OUTPUT_MODERATION_PATTERN = /\boutput(?: text)? data may contain\b/i

/** ACP rejected inline images because the connection/model was not declared vision-capable. */
const IMAGE_NOT_ADVERTISED_PATTERN = /inline image prompts were not advertised/i
const IMAGE_MODEL_UNDECLARED_PATTERN = /does not declare image input/i

export function isModerationError(raw: string): boolean {
  return MODERATION_PATTERN.test(raw)
}

export function isOutputModerationError(raw: string): boolean {
  return isModerationError(raw) && OUTPUT_MODERATION_PATTERN.test(raw)
}

/** A prompt carrying images hit a route that is not declared image-capable. */
export function isImageCapabilityError(raw: string): boolean {
  return IMAGE_NOT_ADVERTISED_PATTERN.test(raw) || IMAGE_MODEL_UNDECLARED_PATTERN.test(raw)
}

/**
 * Replace an opaque provider error with something the user can act on. Only
 * errors we can explain are rewritten; everything else stays verbatim so a
 * genuine bug still reads as one.
 */
export function describeTurnFailure(raw: string): string {
  if (isModerationError(raw)) {
    if (INPUT_MODERATION_PATTERN.test(raw)) {
      return '输入内容审查未通过。请检查本轮输入或历史消息（含工具结果），原样重试可能仍会失败。'
    }
    if (isOutputModerationError(raw)) {
      return '输出内容审查未通过，本轮回答已中断。可调整提问后重试。'
    }
    return '内容审查未通过，本轮已中断。'
  }
  if (isImageCapabilityError(raw)) {
    return '当前模型不支持图片输入。请切换到支持图片的模型后重发，或在模型管理里为该模型开启图片输入。'
  }
  if (/^(?:Internal error: turn failed: )?Error code: 400$/i.test(raw.trim())) {
    return '上游返回 400，未提供具体原因。'
  }
  return raw
}