<script setup lang="ts">
// The router's root: every view renders here, and the toast sits above all of them.
import { Check, ExternalLink } from "lucide-vue-next";
import { ui } from "./client/store";
</script>

<template>
  <RouterView />
  <Transition name="toast"
    ><div v-if="ui.toast" class="toast" role="status">
      <Check :size="18" />{{ ui.toast }}
      <template v-if="ui.toastLink">
        <RouterLink
          v-if="ui.toastLink.href.startsWith('/')"
          class="toast-link"
          :to="ui.toastLink.href"
          >{{ ui.toastLink.label }}</RouterLink
        >
        <a v-else class="toast-link" :href="ui.toastLink.href" target="_blank" rel="noopener"
          >{{ ui.toastLink.label }}<ExternalLink :size="14"
        /></a>
      </template></div
  ></Transition>
</template>
