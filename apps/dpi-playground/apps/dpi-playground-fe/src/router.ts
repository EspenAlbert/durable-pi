// Every view has a stable route: the hub UI at the root, the review pages under /peer-review
// (a review's full-screen turn transcript at /peer-review/{session}/transcript),
// my own PRs at /my-prs, the eval labeling page at /eval/cases. The hub server falls back to
// index.html, so history routes load directly.
import { createRouter, createWebHistory } from "vue-router";
import App from "./App.vue";

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: "/", name: "hub", component: App },
    // A conversation (an agent) in a dpi session on a device; ids are per session.
    {
      path: "/devices/:device/sessions/:session/conversations/:conversation",
      name: "conversation",
      component: App,
    },
    {
      path: "/peer-review",
      name: "review-queue",
      component: () => import("./views/ReviewQueue.vue"),
    },
    {
      path: "/peer-review/:session",
      name: "review",
      component: () => import("./views/ReviewPage.vue"),
      props: true,
    },
    // The review's turns, one full-screen tab each, for debugging the review prompt.
    {
      path: "/peer-review/:session/transcript",
      name: "review-transcript",
      component: () => import("./views/TurnTranscript.vue"),
      props: true,
    },
    { path: "/my-prs", name: "my-prs", component: () => import("./views/MyPrs.vue") },
    { path: "/eval/cases", name: "eval-cases", component: () => import("./views/EvalCases.vue") },
    { path: "/:rest(.*)*", redirect: "/" },
  ],
});
