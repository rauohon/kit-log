import { createApp } from 'vue';
import { createRouter, createWebHistory } from 'vue-router';
import App from './App.vue';
import KitList from './views/KitList.vue';
import ImportView from './views/ImportView.vue';
import KitDetail from './views/KitDetail.vue';
import TaxonomyView from './views/TaxonomyView.vue';
import ViewerView from './views/ViewerView.vue';
import PagesView from './views/PagesView.vue';
import AiJobsView from './views/AiJobsView.vue';
import './styles.css';

const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', component: KitList },
    { path: '/import', component: ImportView },
    { path: '/taxonomy', component: TaxonomyView },
    { path: '/ai', component: AiJobsView },
    { path: '/kits/:id', component: KitDetail, props: (r) => ({ id: Number(r.params.id) }) },
    { path: '/kits/:id/pages', component: PagesView, props: (r) => ({ id: Number(r.params.id) }), meta: { wide: true } },
    { path: '/kits/:id/view', component: ViewerView, props: (r) => ({ id: Number(r.params.id) }), meta: { wide: true } },
  ],
});

createApp(App).use(router).mount('#app');
