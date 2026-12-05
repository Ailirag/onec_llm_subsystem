import fs from 'node:fs';
import { standExec } from '../_stand.mjs';
import { uiCommandTimeout, waitForUiReady } from './_wait-ready.mjs';

export const name = 'Спринт 3: подтверждение write MCP в диалоге, измерение Коллекция в AI_ИдентификаторыЧанков и шаблон 1С:MDM';
export const tags = ['interface', 'mcp', 'rag', 'sprint3'];
export const severity = 'critical';
export const timeout = uiCommandTimeout;

export default async function(ctx) {
  const { navigateLink, getFormState, getPage, assert, step } = ctx;

  await step('Проверить представление режима Подтверждать и версию поставки 1.2.0.0', async () => {
    const info = await standExec(`
      Режим = Строка(Перечисления.AI_РежимВыполненияMCP.Подтверждать);
      Статус = Строка(Перечисления.AI_СтатусАгентскойОперации.ОжидаетПодтверждения);
      ЕстьКоллекция = Метаданные.РегистрыСведений.AI_ИдентификаторыЧанков.Измерения.Найти("Коллекция") <> Неопределено;
      Результат = Новый Структура(
        "Режим,Статус,ЕстьКоллекция",
        Режим,
        Статус,
        ЕстьКоллекция);`);
    assert.ok(
      info.Режим.includes('подтверждение') && !info.Режим.includes('пока не поддерживается'),
      `Устаревшее представление AI_РежимВыполненияMCP.Подтверждать: ${info.Режим}`,
    );
    assert.ok(
      info.Статус.includes('Ожидает подтверждения'),
      `Неожиданное представление AI_СтатусАгентскойОперации.ОжидаетПодтверждения: ${info.Статус}`,
    );
    assert.equal(info.ЕстьКоллекция, true, 'В AI_ИдентификаторыЧанков отсутствует измерение Коллекция');
  });

  await step('Проверить шаблон сценариев 1С:MDM на соответствие схеме и запрету прямой записи', async () => {
    const templateUrl = new URL('../../../integrations/mdm/mdm-scenarios-template.json', import.meta.url);
    const schemaUrl = new URL('../../../docs/scenario-package.schema.json', import.meta.url);
    const template = JSON.parse(fs.readFileSync(templateUrl, 'utf8'));
    const schema = JSON.parse(fs.readFileSync(schemaUrl, 'utf8'));
    assert.equal(template.schema, 2, 'Шаблон MDM должен использовать schema=2');
    assert.ok(Array.isArray(template.launch_places) && template.launch_places.length >= 2,
      'В шаблоне MDM должно быть не менее 2 мест запуска');
    for (const place of template.launch_places) {
      assert.equal(place.forbid_direct_write, true, `В месте запуска "${place.name}" должен быть forbid_direct_write=true`);
      assert.notEqual(place.action_kind, 'ЗаписатьОбъект', `Место запуска "${place.name}" не должно использовать ЗаписатьОбъект`);
    }
    assert.ok(
      Boolean(schema.$defs?.launchPlace?.properties?.forbid_direct_write),
      'В scenario-package.schema.json отсутствует поле forbid_direct_write',
    );
  });

  await step('Открыть ДиалогСАгентом и проверить отсутствие ошибок с панелью подтверждения MCP', async () => {
    await navigateLink('e1cib/app/Обработка.AI_ЧатПоДаннымБазы');
    await waitForUiReady(getPage);
    const state = await getFormState();
    assert.ok(
      !state.errorModal && !state.errors?.modal && !state.errors?.balloon,
      `Ошибка при открытии AI_ЧатПоДаннымБазы: ${JSON.stringify(state.errors ?? {})}`,
    );
    assert.ok(state.formCount > 0, `Форма ДиалогСАгентом не открылась: ${JSON.stringify(state)}`);
  });

  await step('Открыть список регистра AI_ИдентификаторыЧанков и проверить колонку Коллекция', async () => {
    await navigateLink('e1cib/list/РегистрСведений.AI_ИдентификаторыЧанков');
    await waitForUiReady(getPage);
    const state = await getFormState();
    assert.ok(
      !state.errorModal && !state.errors?.modal && !state.errors?.balloon,
      `Ошибка при открытии AI_ИдентификаторыЧанков: ${JSON.stringify(state.errors ?? {})}`,
    );
    const serialized = JSON.stringify(state);
    assert.ok(
      serialized.includes('Коллекция'),
      'В списке AI_ИдентификаторыЧанков отсутствует колонка Коллекция',
    );
  });

  await step('Проверить паспорта пользовательских инструкций v1.2 и встроенную F1-справку настроек', async () => {
    for (const scenario of ['security-settings-and-secrets', 'mcp-write-confirmation', 'safe-scenario-launch']) {
      const passportUrl = new URL(`../guides/${scenario}.guide.json`, import.meta.url);
      const scriptUrl = new URL(`../guides/${scenario}.mjs`, import.meta.url);
      assert.ok(fs.existsSync(scriptUrl), `Отсутствует сценарий инструкции: ${scenario}.mjs`);
      const passport = JSON.parse(fs.readFileSync(passportUrl, 'utf8'));
      assert.equal(passport.schemaVersion, 1, `Некорректная schemaVersion в ${scenario}.guide.json`);
      assert.ok(Array.isArray(passport.help) && passport.help.length > 0, `Пустой список help в ${scenario}.guide.json`);
    }

    await navigateLink('e1cib/app/ОбщаяФорма.AI_НастройкиПодсистемы');
    await waitForUiReady(getPage);
    await getPage().keyboard.press('F1');
    let helpChecked = false;
    for (let attempt = 0; attempt < 15; attempt += 1) {
      for (const frame of getPage().frames()) {
        const info = await frame.evaluate(() => {
          const h1 = document.querySelector('h1');
          if (!h1) return null;
          const imgs = Array.from(document.images);
          return {
            title: h1.innerText.trim(),
            hasSecurity: document.body.innerText.includes('Отключить проверку сертификатов TLS'),
            unloaded: imgs.filter(img => !img.complete || img.naturalWidth === 0).length,
          };
        }).catch(() => null);
        if (info && info.title === 'Настройки подсистемы LLM' && info.hasSecurity && info.unloaded === 0) {
          helpChecked = true;
          break;
        }
      }
      if (helpChecked) break;
      await getPage().waitForTimeout(500);
    }
    assert.equal(helpChecked, true, 'F1-справка AI_НастройкиПодсистемы не открылась или не содержит актуальный раздел «Безопасность и сеть»');
  });
}
