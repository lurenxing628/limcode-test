<script setup lang="ts">
import {
  IconArrowBackUp,
  IconArrowFork,
  IconCheck,
  IconCopy,
  IconEdit,
  IconRefresh,
  IconTrash
} from '@tabler/icons-vue';
import type { MessageRecord } from '@shared/protocol';

defineProps<{
  role: MessageRecord['role'];
  steeringInput?: boolean;
  inFooter?: boolean;
  detailReady: boolean;
  editMutationBlocked: boolean;
  retryMutationBlocked: boolean;
  compactMutationBlocked: boolean;
  compactCount: number;
  forkMutationBlocked: boolean;
  terminatedPartial: boolean;
  floorNumber: number;
  copying: boolean;
  copied: boolean;
  copyDisabled: boolean;
  messageMutationBlocked: boolean;
}>();

const emit = defineEmits<{
  (event: 'resend-as-new'): void;
  (event: 'edit'): void;
  (event: 'retry'): void;
  (event: 'compact'): void;
  (event: 'fork'): void;
  (event: 'copy'): void;
  (event: 'delete'): void;
}>();
</script>

<template>
  <div class="message-actions" :class="{ 'in-footer': inFooter }" aria-label="消息操作">
    <button
      v-if="role === 'user' && steeringInput"
      type="button"
      class="message-action-button"
      :disabled="!detailReady"
      aria-label="作为新消息发送"
      title="转向消息不能编辑重跑；把内容放回输入框，作为新消息发送"
      @click="emit('resend-as-new')"
    >
      <IconArrowBackUp class="message-action-icon" stroke="2" aria-hidden="true" />
    </button>
    <button
      v-if="role === 'user' && !steeringInput"
      type="button"
      class="message-action-button"
      :disabled="editMutationBlocked"
      aria-label="编辑消息"
      :title="!detailReady ? '消息附件仍在加载，请稍候' : '编辑消息'"
      @click="emit('edit')"
    >
      <IconEdit class="message-action-icon" stroke="2" aria-hidden="true" />
    </button>
    <button
      v-if="role !== 'user'"
      type="button"
      class="message-action-button"
      :disabled="retryMutationBlocked"
      aria-label="重试此消息"
      title="重试此消息"
      @click="emit('retry')"
    >
      <IconRefresh class="message-action-icon" stroke="2" aria-hidden="true" />
    </button>
    <button
      type="button"
      class="message-action-button"
      :disabled="compactMutationBlocked || compactCount < 1"
      aria-label="总结到此处"
      title="总结到此处"
      data-testid="compression-start-to"
      @click="emit('compact')"
    >
      <svg class="message-action-icon message-compact-icon" viewBox="0 0 24 24" focusable="false" aria-hidden="true">
        <path class="message-compact-icon-top" d="M5 5h14l-7 6z" />
        <path class="message-compact-icon-bottom" d="M5 19h14l-7 -6z" />
      </svg>
    </button>
    <button
      type="button"
      class="message-action-button"
      :disabled="forkMutationBlocked || terminatedPartial || floorNumber < 1"
      :aria-label="terminatedPartial ? '已终止的未完成回复不能作为分支位置' : '复制本对话至此'"
      :title="terminatedPartial ? '请选择上一条完整消息创建分支' : '复制本对话至此'"
      @click="emit('fork')"
    >
      <IconArrowFork class="message-action-icon" stroke="2" aria-hidden="true" />
    </button>
    <button
      type="button"
      class="message-action-button"
      :class="{ 'is-copied': copied }"
      :disabled="copyDisabled"
      :aria-label="copying ? '正在读取完整消息' : copied ? '已复制消息' : '复制消息'"
      :title="copying ? '正在读取完整消息' : copied ? '已复制' : '复制完整消息'"
      @click="emit('copy')"
    >
      <IconCheck v-if="copied" class="message-action-icon" stroke="2" aria-hidden="true" />
      <IconCopy v-else class="message-action-icon" stroke="2" aria-hidden="true" />
    </button>
    <button
      type="button"
      class="message-action-button"
      :disabled="messageMutationBlocked"
      aria-label="删除到此消息"
      title="删除到此消息"
      @click="emit('delete')"
    >
      <IconTrash class="message-action-icon" stroke="2" aria-hidden="true" />
    </button>
  </div>
</template>

<style scoped>
.message-actions {
  position: absolute;
  top: var(--message-floor-padding-block, var(--space-2));
  right: var(--conversation-content-padding-right, calc(var(--space-4) + 24px));
  display: flex;
  align-items: center;
  gap: var(--space-1);
  opacity: 0;
  pointer-events: none;
  transition: opacity var(--lc-message-actions-fade-duration) ease-out;
}

.message-actions.in-footer {
  position: static;
  top: auto;
  right: auto;
  flex: 0 0 auto;
  gap: 2px;
}

.message-actions:focus-within {
  opacity: 1;
  pointer-events: auto;
}

.message-action-button {
  width: 26px;
  height: 26px;
  min-width: 0;
  min-height: 0;
  padding: 0;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--vscode-descriptionForeground);
  background: transparent;
  cursor: pointer;
}

.message-actions.in-footer .message-action-button {
  width: 22px;
  height: 22px;
}

.message-action-button:hover:not(:disabled),
.message-action-button:focus-visible {
  color: var(--vscode-foreground);
  background: transparent;
  border-color: transparent;
}

.message-action-button:focus-visible {
  outline: none;
}

.message-action-button:disabled {
  opacity: 0.45;
  border-color: transparent;
  cursor: default;
}

.message-action-button.is-loading .message-action-icon {
  opacity: 0.55;
}

.message-action-icon {
  width: 15px;
  height: 15px;
  pointer-events: none;
}

.message-actions.in-footer .message-action-icon {
  width: 14px;
  height: 14px;
}

.message-compact-icon path {
  fill: currentColor;
  stroke: none;
}
</style>
