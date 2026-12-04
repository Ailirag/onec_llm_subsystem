import fs from 'node:fs';
import { standExec } from '../_stand.mjs';
import { uiCommandTimeout, waitForUiReady } from './_wait-ready.mjs';

export const name = 'Агентская навигация, вынесенная AI_КонсольЗапросов и настройки Спринта 2';
export const tags = ['interface', 'agent', 'navigation', 'sprint2'];
export const severity = 'critical';
export const timeout = uiCommandTimeout;

export async function setup(ctx) {
  ctx.state = await standExec(`
    Провайдер = Справочники.AI_Провайдеры.СоздатьЭлемент();
    Провайдер.Наименование = Параметры.Метка + " Provider";
    Провайдер.ПередаватьИдентификациюШлюзу = Истина;
    Провайдер.Записать();

    Сценарий = Справочники.AI_Сценарии.СоздатьЭлемент();
    Сценарий.Код = Параметры.КодСценария;
    Сценарий.Наименование = Параметры.Метка + " Scenario";
    Сценарий.ВерсияКонтракта = 1;
    Сценарий.МаксимумПопыток = 1;
    Сценарий.Записать();

    Место = Справочники.AI_МестаЗапускаСценариев.СоздатьЭлемент();
    Место.Наименование = Параметры.Метка + " LaunchPlace";
    Место.Сценарий = Сценарий.Ссылка;
    Место.ТипМеста = "Объект";
    Место.ПолноеИмяМетаданных = "*";
    Место.ВидДействия = Перечисления.AI_ВидДействия.ЗаполнитьФорму;
    Место.ЗапретитьПрямуюЗапись = Истина;
    Место.Записать();

    Результат = Новый Структура(
      "СсылкаПровайдера,АдресПровайдера,СсылкаСценария,СсылкаМеста,АдресМеста",
      Провайдер.Ссылка,
      ПолучитьНавигационнуюСсылку(Провайдер.Ссылка),
      Сценарий.Ссылка,
      Место.Ссылка,
      ПолучитьНавигационнуюСсылку(Место.Ссылка));`,
  {
    params: {
      Метка: `Sprint2 UI ${Date.now()}`,
      КодСценария: `S2UI${String(Date.now()).slice(-6)}`,
    },
  });
}

export async function teardown(ctx) {
  if (!ctx.state?.СсылкаПровайдера?._ref && !ctx.state?.СсылкаМеста?._ref && !ctx.state?.СсылкаСценария?._ref) return;
  await standExec(`
    Если ЗначениеЗаполнено(Параметры.МестоUUID) Тогда
      Объект = Справочники.AI_МестаЗапускаСценариев.ПолучитьСсылку(
        Новый УникальныйИдентификатор(Параметры.МестоUUID)).ПолучитьОбъект();
      Объект.УстановитьПометкуУдаления(Истина);
    КонецЕсли;
    Если ЗначениеЗаполнено(Параметры.СценарийUUID) Тогда
      Объект = Справочники.AI_Сценарии.ПолучитьСсылку(
        Новый УникальныйИдентификатор(Параметры.СценарийUUID)).ПолучитьОбъект();
      Объект.УстановитьПометкуУдаления(Истина);
    КонецЕсли;
    Если ЗначениеЗаполнено(Параметры.ПровайдерUUID) Тогда
      Объект = Справочники.AI_Провайдеры.ПолучитьСсылку(
        Новый УникальныйИдентификатор(Параметры.ПровайдерUUID)).ПолучитьОбъект();
      Объект.УстановитьПометкуУдаления(Истина);
    КонецЕсли;
    Результат = Истина;`,
  {
    params: {
      ПровайдерUUID: ctx.state?.СсылкаПровайдера?._ref ?? '',
      СценарийUUID: ctx.state?.СсылкаСценария?._ref ?? '',
      МестоUUID: ctx.state?.СсылкаМеста?._ref ?? '',
    },
  });
}

export default async function(ctx) {
  const { navigateLink, getFormState, getPage, assert, step } = ctx;
  const formModuleUrl = new URL(
    '../../../cfe llm/DataProcessors/AI_ЧатПоДаннымБазы/Forms/ДиалогСАгентом/Ext/Form/Module.bsl',
    import.meta.url,
  );
  const toolsModuleUrl = new URL(
    '../../../cfe llm/CommonModules/AI_ИнструментыАгента/Ext/Module.bsl',
    import.meta.url,
  );

  await step('Проверить клиентский обработчик результата show_objects', async () => {
    const formModule = fs.readFileSync(formModuleUrl, 'utf8');
    assert.ok(
      formModule.includes('Шаг.Инструмент = "show_objects"')
        && formModule.includes('ПодготовитьКлиентскоеДействиеНаСервере'),
      'Форма чата не обрабатывает завершенный шаг show_objects',
    );
    assert.ok(
      formModule.includes('Действие.ПолноеИмя + ".ФормаОбъекта"')
        && formModule.includes('Действие.ПолноеИмя + ".ФормаСписка"'),
      'Клиент не строит стандартные формы объекта и списка',
    );
  });

  await step('Проверить семантическую границу инструмента show_objects', async () => {
    const toolsModule = fs.readFileSync(toolsModuleUrl, 'utf8');
    assert.ok(
      toolsModule.includes('AI_ПолитикиАгента.ОбъектРазрешен')
        && toolsModule.includes('ПравоДоступа("Просмотр", ОписаниеОбъекта)'),
      'show_objects не проверяет профиль агента и право просмотра',
    );
    assert.ok(
      toolsModule.includes('Метаданные.Справочники.Содержит(ОписаниеОбъекта)')
        && toolsModule.includes('Метаданные.Документы.Содержит(ОписаниеОбъекта)'),
      'show_objects не ограничен справочниками и документами',
    );
    assert.ok(
      !toolsModule.includes('Свойства.Вставить("form"'),
      'Схема инструмента позволяет модели передать произвольное имя формы',
    );
  });

  await step('Администратор открывает вынесенную обработку AI_КонсольЗапросов', async () => {
    await navigateLink('e1cib/app/Обработка.AI_КонсольЗапросов');
    await waitForUiReady(getPage);
    const state = await getFormState();
    assert.ok(
      !state.errorModal && !state.errors?.modal && !state.errors?.balloon,
      `Ошибка при открытии AI_КонсольЗапросов: ${JSON.stringify(state.errors ?? {})}`,
    );
    assert.ok(state.formCount > 0, `Форма AI_КонсольЗапросов не открылась: ${JSON.stringify(state)}`);
    const serialized = JSON.stringify(state);
    assert.ok(
      /Консоль запросов/i.test(serialized),
      `Ожидалась открытая форма Консоль запросов: ${serialized.slice(0, 400)}`,
    );
  });

  await step('В форме AI_Провайдеры доступен флажок идентификации шлюза', async () => {
    await navigateLink(ctx.state.АдресПровайдера);
    await waitForUiReady(getPage);
    const state = await getFormState();
    assert.ok(
      !state.errorModal && !state.errors?.modal && !state.errors?.balloon,
      `Ошибка при открытии AI_Провайдеры: ${JSON.stringify(state.errors ?? {})}`,
    );
    const serialized = JSON.stringify(state);
    assert.ok(
      serialized.includes('Передавать пользователя и сценарий в LLM-шлюз')
        || serialized.includes('ПередаватьИдентификациюШлюзу'),
      'На форме AI_Провайдеры отсутствует поле ПередаватьИдентификациюШлюзу',
    );
  });

  await step('В форме AI_МестаЗапускаСценариев доступен флажок запрета прямой записи', async () => {
    await navigateLink(ctx.state.АдресМеста);
    await waitForUiReady(getPage);
    const state = await getFormState();
    assert.ok(
      !state.errorModal && !state.errors?.modal && !state.errors?.balloon,
      `Ошибка при открытии AI_МестаЗапускаСценариев: ${JSON.stringify(state.errors ?? {})}`,
    );
    const serialized = JSON.stringify(state);
    assert.ok(
      serialized.includes('Запретить прямую запись мимо формы')
        || serialized.includes('ЗапретитьПрямуюЗапись'),
      'На форме AI_МестаЗапускаСценариев отсутствует поле ЗапретитьПрямуюЗапись',
    );
  });
}
