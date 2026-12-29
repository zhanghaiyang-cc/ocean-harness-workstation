/**
 * Whether a model is declared image-capable in the saved settings.
 *
 * Mirrors what DSH derives from the patch (`input: [text, image]`): a model not
 * listed in its provider's `visionModels` is text-only, so an image prompt on it
 * is refused before any request leaves the app. Shared so the composer can warn
 * ahead of a doomed turn and the main process can explain the failure.
 */
import type { ModelRef, ProviderSetting } from './types.ts'

export function providerModelAcceptsImages(
  providers: readonly ProviderSetting[],
  ref: ModelRef | null | undefined,
): boolean {
  if (!ref) return false
  const provider = providers.find((entry) => entry.id === ref.provider)
  return (provider?.visionModels ?? []).includes(ref.model)
}
