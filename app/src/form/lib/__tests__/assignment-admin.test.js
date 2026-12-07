import { findAssignmentAdmId, getAssignmentAdmName } from '../assignment-admin';
import { crudForms } from '../../../database/crud';
import cascades from '../../../lib/cascades';

jest.mock('../../../database/crud', () => ({
  crudForms: {
    getMyForms: jest.fn(),
  },
}));

jest.mock('../../../lib/cascades', () => ({
  __esModule: true,
  default: {
    loadDataSource: jest.fn(),
  },
}));

// A stored form row: `json` is the serialized form definition.
const formRow = (questionGroup) => ({ json: JSON.stringify({ question_group: questionGroup }) });

const admQuestion = (parentId) => ({
  id: 1,
  type: 'cascade',
  source: { file: 'administrator.sqlite', parent_id: parentId },
});

const entityQuestion = {
  id: 2,
  type: 'cascade',
  source: { file: 'entity_data.sqlite', cascade_type: 9 },
};

describe('findAssignmentAdmId', () => {
  it('returns the first assigned admin id from an administration cascade', () => {
    const forms = [formRow([{ question: [admQuestion([12, 34])] }])];
    expect(findAssignmentAdmId(forms)).toBe(12);
  });

  it('scans across forms and ignores ones without an administration cascade', () => {
    const forms = [
      formRow([{ question: [{ id: 3, type: 'input' }] }]),
      formRow([{ question: [admQuestion([77])] }]),
    ];
    expect(findAssignmentAdmId(forms)).toBe(77);
  });

  it('ignores entity cascades (deprecated, never administration)', () => {
    expect(findAssignmentAdmId([formRow([{ question: [entityQuestion] }])])).toBeNull();
  });

  it('returns null when an administration cascade carries no parent_id', () => {
    expect(findAssignmentAdmId([formRow([{ question: [admQuestion([])] }])])).toBeNull();
  });

  it('returns null for no forms', () => {
    expect(findAssignmentAdmId([])).toBeNull();
    expect(findAssignmentAdmId()).toBeNull();
  });

  it('skips a form with unparseable or empty json without throwing', () => {
    const forms = [{ json: null }, formRow([{ question: [admQuestion([5])] }])];
    expect(findAssignmentAdmId(forms)).toBe(5);
  });
});

describe('getAssignmentAdmName', () => {
  const db = {};

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('resolves the admin leaf name from administrator.sqlite', async () => {
    crudForms.getMyForms.mockResolvedValue([formRow([{ question: [admQuestion([12])] }])]);
    cascades.loadDataSource.mockResolvedValue({ id: 12, name: 'Puntland' });

    await expect(getAssignmentAdmName(db)).resolves.toBe('Puntland');
    expect(cascades.loadDataSource).toHaveBeenCalledWith({ file: 'administrator.sqlite' }, 12);
  });

  it('returns null and never opens the cascade db when there is no admin cascade', async () => {
    crudForms.getMyForms.mockResolvedValue([formRow([{ question: [{ id: 3, type: 'input' }] }])]);

    await expect(getAssignmentAdmName(db)).resolves.toBeNull();
    expect(cascades.loadDataSource).not.toHaveBeenCalled();
  });

  it('returns null when the resolved node has no name', async () => {
    crudForms.getMyForms.mockResolvedValue([formRow([{ question: [admQuestion([12])] }])]);
    cascades.loadDataSource.mockResolvedValue(null);

    await expect(getAssignmentAdmName(db)).resolves.toBeNull();
  });
});
