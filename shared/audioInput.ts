/** Encoded containers accepted by read and sent as native Responses audio, not documents. */
export const AUDIO_INPUT_MIME = { '.mp3': 'audio/mpeg', '.wav': 'audio/wav' } as const;

export function isAudioInputMime(mime: string): boolean {
  return mime === AUDIO_INPUT_MIME['.mp3'] || mime === AUDIO_INPUT_MIME['.wav'];
}

/** https://developers.openai.com/api/docs/guides/audio-understanding */
export function responsesAudioBlock(mime: string, data: string) {
  return { type: 'input_audio' as const, audio_url: `data:${mime};base64,${data}` };
}
