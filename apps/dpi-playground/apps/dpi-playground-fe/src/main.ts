import { createApp } from "vue";
import Root from "./Root.vue";
import { router } from "./router";
import "./style.css";
import "./network.css";
import "./jobs.css";
import "./extensions.css";
import "./wips/review.css";
createApp(Root).use(router).mount("#app");
