import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { invalidContactField, normalizePhone, refusedContactField } from '../src/lib/checkout-rules.ts';
import type { CheckoutFormValues } from '../src/lib/demo-store.ts';

const form: CheckoutFormValues = {
  fullName: 'Олена Коваль', email: 'buyer@example.invalid', phone: '+380501112233', city: 'Київ', address: 'Відділення 1',
  deliveryMethod: 'nova-poshta-branch', paymentMethod: 'partial-prepayment', comment: '',
};
const invalid = (changes: Partial<CheckoutFormValues>) => invalidContactField({ ...form, ...changes });

/** The same examples as in apps/api/test/order-validation.test.ts of SKUFnya. */
describe('phone number', () => {
  it('a Ukrainian number has one form, however it was typed', () => {
    for (const phone of ['+380501112233', '380501112233', '0501112233', '80501112233', '00380501112233', '050 111 22 33', '(050) 111-22-33',
      '+38 (050) 111-22-33', '+380 (50) 111 22 33', '+380 (050) 111-22-33', '8 (050) 111-22-33', ' 050.111.22.33 ', '050/111-22-33',
      '050\u00a0111–22\u201133', '\u202a+380501112233\u202c']) {
      assert.equal(normalizePhone(phone), '+380501112233', JSON.stringify(phone));
      assert.equal(invalid({ phone }), null, JSON.stringify(phone));
    }
  });
  it('a number from another country keeps its digits', () => {
    for (const [phone, expected] of [['+48 601 234 567', '+48601234567'], ['0048 601 234 567', '+48601234567'], ['+49 (1512) 345-67-89', '+4915123456789'],
      ['+1 (212) 555-0123', '+12125550123'], ['+372 5123 4567', '+37251234567'], ['48601234567', '48601234567']]) {
      assert.equal(normalizePhone(phone), expected);
    }
  });
  it('text and a number that is certainly wrong are refused', () => {
    for (const phone of ['', '     ', '-----', '+++++', 'hello', 'telephone', 'тел. 0501112233', '0501112233 Марія', '+380 50 111 22 3x', '12345', '050111223',
      '+380 50 111 22', '+380 50 111 22 333', '38050111223', '05011122334', '0000000000', '+380000000000', '1111111111', '+11111111111', '0501112233, 0671112233',
      '+050 111', '+38+0501112233', '1234567890123456']) {
      assert.equal(normalizePhone(phone), null, phone);
      assert.equal(invalid({ phone }), 'phone', phone);
    }
  });
});

describe('checkout contact fields', () => {
  it('a name needs a letter of any alphabet, not only spaces or signs', () => {
    for (const fullName of ['', '   ', ' \t ', '\u00a0\u00a0\u00a0', '\u200b\u200b\u200b', '---', "'’", '12345', ' Я ']) assert.equal(invalid({ fullName }), 'fullName', JSON.stringify(fullName));
    for (const fullName of ['  Тарас    Шевченко ', "Мар'яна Нечуй-Левицька", 'Лук’ян О’Ґорман', 'Jean-François D’Arcy Jr.', 'Łukasz Żółć', '李小龙', 'محمد علي', 'Ян']) {
      assert.equal(invalid({ fullName }), null, fullName);
    }
  });
  it('spaces are not a city or an address', () => {
    for (const city of ['', '    ', ' К ']) assert.equal(invalid({ city }), 'city', city);
    for (const address of ['', '     ', ' 1   ']) assert.equal(invalid({ address }), 'address', address);
    assert.equal(invalid({ city: ' Яр ', address: '№ 5' }), null);
  });
  it('names the first field to correct in the order of the form', () => {
    assert.equal(invalid({ fullName: ' ', email: 'x', phone: 'hello', city: ' ', address: ' ' }), 'fullName');
    assert.equal(invalid({ email: 'buyer@example', phone: 'hello' }), 'email');
    assert.equal(invalid({ phone: 'hello', address: ' ' }), 'phone');
  });
  it('finds the field that the API refused and ignores every other answer', () => {
    const refusal = (fieldErrors: unknown) => ({ status: 400, payload: { error: 'BAD_REQUEST', details: { formErrors: [], fieldErrors } } });
    assert.equal(refusedContactField(refusal({ email: ['Invalid email address'] })), 'email');
    assert.equal(refusedContactField(refusal({ address: ['Too small'], phone: ['Invalid phone number'] })), 'phone');
    for (const error of [refusal({ items: ['Unsupported characters'] }), refusal({}), refusal(undefined), { payload: { details: null } }, { payload: null },
      { status: 400, payload: { error: 'INVALID_RESIN_COLOR', details: { index: 0, colorSlug: 'pearl' } } }, new TypeError('Failed to fetch'), null, undefined]) {
      assert.equal(refusedContactField(error), null);
    }
  });
});
