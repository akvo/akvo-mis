import React from 'react';
import { render } from '@testing-library/react-native';
import { Text } from 'react-native';
import BaseLayout from '..';

describe('BaseLayout component', () => {
  it('renders page without props correctly', () => {
    const { getByTestId, queryByTestId } = render(
      <BaseLayout>
        <Text testID="child" />
      </BaseLayout>,
    );
    expect(getByTestId('child')).toBeDefined();
    expect(queryByTestId('base-layout-page-title')).toBeNull();
    expect(queryByTestId('search-bar')).toBeNull();
  });

  it('renders page with title correctly', () => {
    const title = 'Example Title';
    const { getByText } = render(<BaseLayout title={title} />);

    const titleElement = getByText(title);
    expect(titleElement).toBeDefined();
  });

  it('renders page with search bar correctly', () => {
    const search = {
      placeholder: 'Search here...',
      show: true,
    };
    const { getByPlaceholderText, getByTestId } = render(<BaseLayout search={search} />);
    const searchBarElement = getByTestId('search-bar');
    expect(searchBarElement).toBeDefined();

    const searchPlaceholderElement = getByPlaceholderText(search.placeholder);
    expect(searchPlaceholderElement).toBeDefined();
  });
});
