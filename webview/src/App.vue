<script setup lang="ts">
import { computed, defineAsyncComponent, h, type Component } from 'vue';
import { useSessionStore } from '@webview/stores/useSessionStore';
import { useBridgeBootstrap } from '@webview/composables/useBridgeBootstrap';
import { EXTENSION_BRAND } from '@shared/extensionIdentity';

const LoadingFallback: Component = {
  name: 'LimcodeViewLoading',
  setup() {
    return () => h('main', { class: 'limcode-loading-shell', role: 'status', 'aria-live': 'polite' }, [
      h('section', { class: 'limcode-loading-card', 'aria-label': `正在打开 ${EXTENSION_BRAND}` }, [
        h('div', { class: 'limcode-loading-mark', 'aria-hidden': 'true' }, [h('span'), h('span'), h('span')]),
        h('div', { class: 'limcode-loading-copy' }, [
          h('div', { class: 'limcode-loading-eyebrow' }, EXTENSION_BRAND),
          h('h1', '正在打开视图'),
          h('p', '正在加载当前视图资源。'),
          h('div', { class: 'limcode-loading-progress', 'aria-hidden': 'true' }, [h('span')])
        ])
      ])
    ]);
  }
};

function asyncView(loader: () => Promise<{ default: Component }>): Component {
  return defineAsyncComponent({
    loader,
    loadingComponent: LoadingFallback,
    delay: 0,
    suspensible: false
  });
}

const ChatView = asyncView(() => import('@webview/views/ChatView.vue'));
const GlobalSettingsView = asyncView(() => import('@webview/views/GlobalSettingsView.vue'));
const WorkflowSettingsView = asyncView(() => import('@webview/views/WorkflowSettingsView.vue'));
const AgentSettingsView = asyncView(() => import('@webview/views/AgentSettingsView.vue'));
const PlanDetailView = asyncView(() => import('@webview/views/PlanDetailView.vue'));

// 必须先完成 bridge 握手，再加载具体业务视图；否则 ChatView/设置页的重组件初始化会阻塞 bridge.ready。
useBridgeBootstrap();
const session = useSessionStore();

const activeView = computed<Component | null>(() => {
  if (session.status !== 'ready') return null;
  if (session.isGlobalSettings) return GlobalSettingsView;
  if (session.isWorkflowSettings) return WorkflowSettingsView;
  if (session.isAgentSettings) return AgentSettingsView;
  if (session.isPlanDetail) return PlanDetailView;
  return ChatView;
});
</script>

<template>
  <main v-if="!activeView && session.runtimeError" class="limcode-runtime-error-shell" role="alert" aria-live="assertive">
    <section class="limcode-runtime-error-card" :aria-label="`${EXTENSION_BRAND} 运行连接不可用`">
      <div class="limcode-runtime-error-eyebrow">{{ EXTENSION_BRAND }}</div>
      <h1>运行连接已停止</h1>
      <p class="limcode-runtime-error-message">{{ session.runtimeError }}</p>
    </section>
  </main>
  <div v-else-if="activeView" class="limcode-app-shell">
    <div v-if="session.runtimeError && !session.isChat" class="limcode-runtime-error-banner" role="alert">
      {{ session.runtimeError }}
    </div>
    <div class="limcode-app-view">
      <component :is="activeView" />
    </div>
  </div>
  <component v-else :is="LoadingFallback" />
</template>

<style scoped>
.limcode-app-shell {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-height: 0;
}

.limcode-app-view {
  flex: 1 1 0;
  min-height: 0;
  width: 100%;
}

.limcode-runtime-error-shell {
  min-height: 100vh;
  display: grid;
  place-items: center;
  padding: 24px 20px;
  box-sizing: border-box;
  color: var(--vscode-foreground, #d4d4d4);
  background: var(--vscode-editor-background, #1e1e1e);
}

.limcode-runtime-error-card {
  width: min(560px, 100%);
  padding: 20px 22px;
  border: 1px solid var(--vscode-inputValidation-errorBorder, var(--vscode-errorForeground, #f48771));
  border-radius: 6px;
  background: var(--vscode-inputValidation-errorBackground, rgba(90, 29, 29, 0.25));
}

.limcode-runtime-error-eyebrow {
  color: var(--vscode-errorForeground, #f48771);
  font-size: 11px;
  font-weight: 650;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

.limcode-runtime-error-card h1 {
  margin: 8px 0 8px;
  font-size: 17px;
  line-height: 1.35;
}

.limcode-runtime-error-message {
  margin: 0;
  color: var(--vscode-foreground, #d4d4d4);
  font-size: 13px;
  line-height: 1.55;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.limcode-runtime-error-banner {
  flex: 0 0 auto;
  padding: 10px 16px;
  color: var(--vscode-errorForeground, #f48771);
  background: var(--vscode-inputValidation-errorBackground, rgba(90, 29, 29, 0.35));
  border-bottom: 1px solid var(--vscode-inputValidation-errorBorder, var(--vscode-errorForeground, #f48771));
  font-size: 12px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
</style>
