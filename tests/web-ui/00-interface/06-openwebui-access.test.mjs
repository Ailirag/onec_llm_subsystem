import { standExec } from '../_stand.mjs';
import { uiCommandTimeout } from './_wait-ready.mjs';

export const name = 'Пользователь LLM не управляет синхронизацией Open WebUI';
export const tags = ['access', 'openwebui'];
export const severity = 'critical';
export const contexts = ['llmUser'];
export const timeout = uiCommandTimeout;

export async function setup(ctx) {
  ctx.state = await standExec(`
    Агент = Справочники.AI_Агенты.СоздатьЭлемент();
    Агент.Наименование = Параметры.Метка;
    Агент.ИдентификаторДляЛогики = Строка(Новый УникальныйИдентификатор);
    Агент.СистемнаяИнструкция = "Тест доступа";
    Агент.Температура = 0.1;
    Агент.МаксТокенов = 1000;
    Агент.РежимДоступа = Перечисления.AI_РежимДоступаАгента.ВсемПользователямLLM;
    Агент.Записать();
    Результат = ПолучитьНавигационнуюСсылку(Агент.Ссылка);`,
  { params: { Метка: `OWUI access ${Date.now()}` } });
}

export default async function({ llmUser, assert, state }) {
  await llmUser.navigateLink(state);
  const form = await llmUser.getFormState();
  // Роль AI_ПользовательLLM читает агента для выполнения, но не имеет View
  // карточки настройки. Прямая ссылка не должна обходить это ограничение.
  assert.equal(form.formCount, 0, `Пользователь LLM открыл настройки агента: ${JSON.stringify(form)}`);
  assert.ok(!(form.tabs || []).some(tab => tab.name === 'Open WebUI'), 'Вкладка импорта доступна обычному пользователю');
  assert.ok(!(form.buttons || []).some(button => button.name === 'Получить состояние'), 'Команда импорта доступна обычному пользователю');
}
