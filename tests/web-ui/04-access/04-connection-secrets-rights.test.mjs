import fs from 'node:fs';

export const name = 'Секреты подключений, настройки безопасности и консоль запросов недоступны пользователю LLM';
export const tags = ['access', 'security'];
export const severity = 'critical';
export const contexts = ['llmUser'];
export const timeout = Number(process.env.ONEC_UI_COMMAND_TIMEOUT_MS || 360000);

function readRoleXml(role) {
  const rightsUrl = new URL(
    `../../../cfe llm/Roles/${role}/Ext/Rights.xml`,
    import.meta.url,
  );
  return fs.readFileSync(rightsUrl, 'utf8');
}

function objectRights(xml, objectName) {
  const escaped = objectName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = xml.match(new RegExp(
    `<object>\\s*<name>${escaped}</name>([\\s\\S]*?)</object>`,
  ));
  if (!match) return new Set();

  return new Set(
    [...match[1].matchAll(
      /<right>\s*<name>([^<]+)<\/name>\s*<value>true<\/value>\s*<\/right>/g,
    )].map(item => item[1]),
  );
}

function setForNewObjects(xml) {
  const match = xml.match(/<setForNewObjects>([^<]+)<\/setForNewObjects>/);
  return match ? match[1].trim().toLowerCase() : '';
}

export default async function(ctx) {
  const { llmUser, assert, step } = ctx;

  await step('Прикладные роли не имеют прав на регистр AI_СекретыПодключений и константы безопасности', async () => {
    const restrictedRoles = [
      'AI_ПользовательLLM',
      'AI_АнализДанныхАгентом',
      'AI_АдминистраторMCP',
      'AI_КонсольЗапросов',
    ];
    const protectedObjects = [
      'InformationRegister.AI_СекретыПодключений',
      'Constant.AI_ОтключитьПроверкуСертификатовTLS',
      'Constant.AI_РазрешитьПроизвольныеФоновыеЗадания',
    ];
    for (const role of restrictedRoles) {
      const xml = readRoleXml(role);
      assert.equal(
        setForNewObjects(xml),
        'false',
        `${role}: setForNewObjects должно быть false`,
      );
      for (const objectName of protectedObjects) {
        assert.equal(
          objectRights(xml, objectName).size,
          0,
          `${role}: найден прямой доступ к ${objectName}`,
        );
      }
    }
    assert.equal(
      setForNewObjects(readRoleXml('AI_ПолныеПрава')),
      'true',
      'AI_ПолныеПрава должна сохранять setForNewObjects=true',
    );
  });

  await step('Пользователь LLM не открывает регистр AI_СекретыПодключений по прямой ссылке', async () => {
    await llmUser.navigateLink('InformationRegister.AI_СекретыПодключений');
    const state = await llmUser.getFormState();
    assert.equal(
      state.formCount,
      0,
      `Прямая ссылка открыла регистр AI_СекретыПодключений: ${JSON.stringify(state)}`,
    );
  });

  await step('Пользователь LLM не открывает AI_НастройкиПодсистемы по прямой ссылке', async () => {
    await llmUser.navigateLink('e1cib/app/ОбщаяФорма.AI_НастройкиПодсистемы');
    const state = await llmUser.getFormState();
    assert.equal(
      state.formCount,
      0,
      `Пользователь без AI_ПолныеПрава открыл AI_НастройкиПодсистемы: ${JSON.stringify(state)}`,
    );
  });

  await step('Пользователь LLM не открывает консоль запросов и защищен контрактом форм', async () => {
    await llmUser.navigateLink('e1cib/app/Обработка.AI_ЧатПоДаннымБазы.Форма.Форма');
    const state = await llmUser.getFormState();
    assert.equal(
      state.formCount,
      0,
      `Пользователь без AI_КонсольЗапросов открыл консоль запросов: ${JSON.stringify(state)}`,
    );

    const consoleModule = fs.readFileSync(
      new URL('../../../cfe llm/DataProcessors/AI_ЧатПоДаннымБазы/Forms/Форма/Ext/Form/Module.bsl', import.meta.url),
      'utf8',
    );
    assert.ok(
      consoleModule.includes('РольДоступна("AI_КонсольЗапросов")')
        && consoleModule.includes('Отказ = Истина'),
      'Форма консоли запросов не проверяет роль AI_КонсольЗапросов в ПриСозданииНаСервере',
    );
    const dialogModule = fs.readFileSync(
      new URL('../../../cfe llm/DataProcessors/AI_ЧатПоДаннымБазы/Forms/ДиалогСАгентом/Ext/Form/Module.bsl', import.meta.url),
      'utf8',
    );
    assert.ok(
      dialogModule.includes('Элементы.ОткрытьКонсоль.Видимость')
        && dialogModule.includes('РольДоступна("AI_КонсольЗапросов")'),
      'Диалог с агентом не скрывает кнопку ОткрытьКонсоль без роли AI_КонсольЗапросов',
    );
  });
}
