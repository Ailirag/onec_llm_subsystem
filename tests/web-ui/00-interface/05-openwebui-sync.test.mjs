import http from 'node:http';
import { standExec } from '../_stand.mjs';
import { openwebui } from '../../mock-provider/openwebui.mjs';
import { uiCommandTimeout, waitForUiReady } from './_wait-ready.mjs';

export const name = 'Open WebUI: получение и применение состояния агента';
export const tags = ['interface', 'openwebui'];
export const severity = 'critical';
export const timeout = uiCommandTimeout;

let server;
let failNextRequest = false;
export async function setup(ctx) {
  server = http.createServer((req, res) => {
    const json = (response, status, value) => {
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify(value));
    };
    if (failNextRequest) {
      failNextRequest = false;
      json(res, 503, { detail: 'fixture unavailable' });
      return;
    }
    if (!openwebui(req, res, new URL(req.url, 'http://127.0.0.1'), json)) json(res, 404, {});
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  ctx.state = await standExec(`
    Агент = Справочники.AI_Агенты.СоздатьЭлемент();
    Агент.Наименование = Параметры.Метка;
    Агент.ИдентификаторДляЛогики = Строка(Новый УникальныйИдентификатор);
    Агент.СистемнаяИнструкция = "LOCAL_UI_INSTRUCTION";
    Агент.МаксТокенов = 1000;
    Агент.Температура = 0.1;
    Агент.ИспользоватьOpenWebUI = Истина;
    Агент.АдресOpenWebUI = Параметры.Адрес;
    Агент.АгентOpenWebUI = "contract-review";
    Агент.ПромптыOpenWebUI = "contract-summary";
    Агент.Записать();
    Результат = Новый Структура("Ссылка,Адрес", Агент.Ссылка, ПолучитьНавигационнуюСсылку(Агент.Ссылка));`,
  { params: { Метка: `OWUI UI ${Date.now()}`, Адрес: `http://127.0.0.1:${server.address().port}/owui` } });
}

export async function teardown() {
  if (server) {
    // 1С удерживает HTTP keep-alive после получения снимка. Завершаем только
    // соединения нашего тестового сервиса, чтобы teardown не ждал их таймаута.
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closed;
  }
}

export default async function(ctx) {
  const { navigateLink, clickElement, fillFields, getFormState, getPage, assert, step } = ctx;
  await step('Открыть настройки и запустить получение', async () => {
    await navigateLink(ctx.state.Адрес);
    await waitForUiReady(getPage);
    await clickElement('Open WebUI');
    await fillFields({ КлючOpenWebUI: 'test-owui-key' });
    await clickElement('Получить состояние');
  });
  await step('Проверить снимок и очистку ключа', async () => {
    const state = await getFormState();
    const preview = JSON.stringify(state);
    assert.ok(preview.includes('Навыков: 1'), 'Нет предпросмотра полученного агента');
    assert.ok(preview.includes('Навыки пропущены (HTTP 404): imported-skill'),
      'В предпросмотре нет предупреждения о пропущенном навыке');
    assert.equal(state.fields.find(field => field.name === 'КлючOpenWebUI')?.value, '', 'Ключ остался в форме');
  });
  await step('Ошибка нового получения отменяет прежний предпросмотр', async () => {
    failNextRequest = true;
    await fillFields({ КлючOpenWebUI: 'test-owui-key' });
    await clickElement('Получить состояние');
    const failed = await getFormState();
    assert.ok(JSON.stringify(failed).includes('HTTP 503'), 'Тестовый отказ источника не показан');
    assert.equal(failed.fields.find(field => field.name === 'КлючOpenWebUI')?.value, '', 'Ключ остался после ошибки');
    await clickElement('Записать и применить');
    assert.ok(JSON.stringify(await getFormState()).includes('Сначала получите состояние'),
      'После ошибки можно применить старый снимок');
    await fillFields({ КлючOpenWebUI: 'test-owui-key' });
    await clickElement('Получить состояние');
  });
  await step('Применить и проверить сохраненные данные', async () => {
    await clickElement('Разрешить замену локальных правок импортированных настроек');
    await clickElement('Записать и применить');
    const state = await getFormState();
    assert.ok(JSON.stringify(state).includes('Снимок применен'), JSON.stringify(state));
    const actual = await standExec(`
      Ссылка = Справочники.AI_Агенты.ПолучитьСсылку(Новый УникальныйИдентификатор(Параметры.UUID));
      Агент = Ссылка.ПолучитьОбъект();
      Результат = Новый Структура("Инструкция,Навыков,Шаблонов,Инструментов",
        Агент.СистемнаяИнструкция, Агент.НаборыЗнаний.Количество(),
        Агент.ШаблоныOpenWebUI.Количество(), Агент.ПрофильMCP.Инструменты.Количество());`,
    { mode: 'none', params: { UUID: ctx.state.Ссылка._ref } });
    assert.ok(actual.Инструкция.includes('Проверь договор'), 'Инструкция не сохранена');
    assert.equal(actual.Навыков, 1);
    assert.equal(actual.Шаблонов, 1);
    assert.equal(actual.Инструментов, 0, 'Несопоставленный tool оказался разрешен');
  });
  await step('Операция в статусе ОжидаетПодтверждения блокирует применение снимка Open WebUI', async () => {
    const check = await standExec(`
      Ссылка = Справочники.AI_Агенты.ПолучитьСсылку(Новый УникальныйИдентификатор(Параметры.UUID));
      ОбъектАгента = Ссылка.ПолучитьОбъект();
      Снимок = ОбъектАгента.СостояниеOpenWebUI.Получить().Снимок;
      Снимок.system = Снимок.system + " (обновление при ожидании подтверждения)";
      ИдОперации = Новый УникальныйИдентификатор;
      Запись = РегистрыСведений.AI_АгентскиеОперации.СоздатьМенеджерЗаписи();
      Запись.ИдентификаторОперации = ИдОперации;
      Запись.Агент = Ссылка;
      Запись.Статус = Перечисления.AI_СтатусАгентскойОперации.ОжидаетПодтверждения;
      Запись.Записать();
      ТекстОшибки = "";
      Попытка
        AI_СинхронизацияOpenWebUI.Применить(Ссылка, Снимок, Истина);
      Исключение
        ТекстОшибки = ОписаниеОшибки();
      КонецПопытки;
      Запись.Удалить();
      Результат = Новый Структура(
        "Заблокировано,Ошибка",
        СтрНайти(ТекстОшибки, "Дождитесь завершения операций агента") > 0,
        ТекстОшибки);`,
    { mode: 'none', params: { UUID: ctx.state.Ссылка._ref } });
    assert.equal(check.Заблокировано, true,
      `Операция в статусе ОжидаетПодтверждения должна блокировать синхронизацию Open WebUI, ошибка: ${check.Ошибка}`);
  });
}
