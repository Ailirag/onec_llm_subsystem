import { standExec } from '../_stand.mjs';
import { uiCommandTimeout, waitForUiReady } from './_wait-ready.mjs';

export const name = 'Настройки безопасности (TLS, фоновые задания) и форма AI_RAG с закрытыми секретами';
export const tags = ['interface', 'security'];
export const severity = 'critical';
export const timeout = uiCommandTimeout;

export async function setup(ctx) {
  ctx.state = await standExec(`
    Провайдер = Справочники.AI_Провайдеры.НайтиПоКоду("ATPROV001", Истина);
    Если Не ЗначениеЗаполнено(Провайдер) Тогда
      ПровайдерОбъект = Справочники.AI_Провайдеры.СоздатьЭлемент();
      ПровайдерОбъект.Наименование = "UI Security Test Provider";
      ПровайдерОбъект.Записать();
      Провайдер = ПровайдерОбъект.Ссылка;
    КонецЕсли;
    Объект = Справочники.AI_RAG.СоздатьЭлемент();
    Объект.Наименование = Параметры.Метка;
    Объект.Владелец = Провайдер;
    Объект.Активен = Истина;
    Объект.EmbeddingURL = "http://127.0.0.1:18081/v1";
    Объект.EmbeddingМодель = "mock-embedding";
    Объект.EmbeddingРазмерность = 4;
    Объект.EmbeddingТаймаутСек = 10;
    Объект.EmbeddingAPIКлюч = "ui-emb-secret-1";
    Объект.QdrantURL = "http://127.0.0.1:18081/qdrant";
    Объект.QdrantТаймаутСек = 10;
    Объект.QdrantAPIКлюч = "ui-qdrant-secret-1";
    Объект.Записать();
    Результат = Новый Структура(
      "Ссылка,Адрес,ОткрытыйEmbedding,ОткрытыйQdrant,СекретEmbedding,СекретQdrant",
      Объект.Ссылка,
      ПолучитьНавигационнуюСсылку(Объект.Ссылка),
      Объект.Ссылка.EmbeddingAPIКлюч,
      Объект.Ссылка.QdrantAPIКлюч,
      AI_СекретыПодключений.ПолучитьКлючRAG(Объект.Ссылка, "Embedding"),
      AI_СекретыПодключений.ПолучитьКлючRAG(Объект.Ссылка, "Qdrant"));`,
  { params: { Метка: `RAG Security UI ${Date.now()}` } });
}

export async function teardown(ctx) {
  if (!ctx.state?.Ссылка?._ref) return;
  await standExec(`
    Ссылка = Справочники.AI_RAG.ПолучитьСсылку(Новый УникальныйИдентификатор(Параметры.UUID));
    AI_СекретыПодключений.Удалить(Ссылка, "Embedding");
    AI_СекретыПодключений.Удалить(Ссылка, "Qdrant");
    Объект = Ссылка.ПолучитьОбъект();
    Объект.УстановитьПометкуУдаления(Истина);
    Результат = Истина;`,
  { params: { UUID: ctx.state.Ссылка._ref } });
}

export default async function(ctx) {
  const { navigateLink, fillFields, clickElement, getFormState, getPage, assert, step } = ctx;

  await step('Проверить настройки безопасности в AI_НастройкиПодсистемы', async () => {
    await navigateLink('e1cib/app/ОбщаяФорма.AI_НастройкиПодсистемы');
    await waitForUiReady(getPage);
    const state = await getFormState();
    assert.ok(
      !state.errorModal && !state.errors?.modal && !state.errors?.balloon,
      `Ошибка при открытии AI_НастройкиПодсистемы: ${JSON.stringify(state.errors ?? {})}`,
    );
    const serialized = JSON.stringify(state);
    assert.ok(
      serialized.includes('Отключить проверку сертификатов TLS'),
      'На форме настроек отсутствует флажок AI_ОтключитьПроверкуСертификатовTLS',
    );
    assert.ok(
      serialized.includes('Разрешить запуск произвольных процедур в менеджере фоновых заданий'),
      'На форме настроек отсутствует флажок AI_РазрешитьПроизвольныеФоновыеЗадания',
    );
  });

  await step('Проверить миграцию секретов AI_RAG в AI_СекретыПодключений', async () => {
    assert.equal(ctx.state.ОткрытыйEmbedding, '', 'Открытое поле EmbeddingAPIКлюч не очищено');
    assert.equal(ctx.state.ОткрытыйQdrant, '', 'Открытое поле QdrantAPIКлюч не очищено');
    assert.equal(ctx.state.СекретEmbedding, 'ui-emb-secret-1', 'Секрет Embedding не перенесен в AI_СекретыПодключений');
    assert.equal(ctx.state.СекретQdrant, 'ui-qdrant-secret-1', 'Секрет Qdrant не перенесен в AI_СекретыПодключений');
  });

  await step('Открыть форму элемента AI_RAG и убедиться, что секреты не раскрываются', async () => {
    await navigateLink(ctx.state.Адрес);
    await waitForUiReady(getPage);
    const state = await getFormState();
    assert.ok(
      !state.errorModal && !state.errors?.modal && !state.errors?.balloon,
      `Ошибка при открытии формы AI_RAG: ${JSON.stringify(state.errors ?? {})}`,
    );
    const serialized = JSON.stringify(state);
    assert.ok(!serialized.includes('ui-emb-secret-1'), 'Ключ Embedding передан на клиент в открытом виде');
    assert.ok(!serialized.includes('ui-qdrant-secret-1'), 'Ключ Qdrant передан на клиент в открытом виде');
    assert.ok(
      serialized.includes('Ключ сохранен в закрытом хранилище'),
      'На форме AI_RAG не отображен статус сохранения ключа в закрытом хранилище',
    );
  });

  await step('Обновить ключ Embedding через форму AI_RAG и проверить сохранение в регистре', async () => {
    await fillFields({ EmbeddingAPIКлючВвод: 'ui-emb-secret-2' });
    await clickElement('Записать');
    await waitForUiReady(getPage);

    const stateAfter = await getFormState();
    assert.ok(
      !stateAfter.errorModal && !stateAfter.errors?.modal && !stateAfter.errors?.balloon,
      `Ошибка при записи формы AI_RAG: ${JSON.stringify(stateAfter.errors ?? {})}`,
    );
    const inputField = (stateAfter.fields || []).find(f => f.name === 'EmbeddingAPIКлючВвод');
    assert.equal(inputField?.value ?? '', '', 'Поле ввода нового ключа Embedding не очистилось после записи');

    const stored = await standExec(`
      Ссылка = Справочники.AI_RAG.ПолучитьСсылку(Новый УникальныйИдентификатор(Параметры.UUID));
      Результат = Новый Структура(
        "ОткрытыйEmbedding,СекретEmbedding,СекретQdrant",
        Ссылка.EmbeddingAPIКлюч,
        AI_СекретыПодключений.ПолучитьКлючRAG(Ссылка, "Embedding"),
        AI_СекретыПодключений.ПолучитьКлючRAG(Ссылка, "Qdrant"));`,
    { mode: 'none', params: { UUID: ctx.state.Ссылка._ref } });
    assert.equal(stored.ОткрытыйEmbedding, '', 'После записи через форму открытое поле EmbeddingAPIКлюч должно быть пустым');
    assert.equal(stored.СекретEmbedding, 'ui-emb-secret-2', 'Новый ключ Embedding не записан в AI_СекретыПодключений');
    assert.equal(stored.СекретQdrant, 'ui-qdrant-secret-1', 'Неизмененный ключ Qdrant не должен сбрасываться');
  });
}
