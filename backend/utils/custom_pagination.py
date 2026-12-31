from rest_framework.response import Response
from rest_framework.pagination import BasePagination, PageNumberPagination


class KeysetPagination(BasePagination):
    """Deletion-safe pagination for a full re-pull consumed by mark-and-sweep.

    PageNumberPagination walks by OFFSET, so if a row is deleted between two
    page requests the window shifts and a sibling row is skipped. A consumer
    that mark-and-sweeps (deletes local rows the server did not return) would
    then drop valid data. Keyset paging walks a stable, immutable key instead -
    the primary key - with ``?last_id=``: each page returns rows with a smaller
    id, so deleting any other row never shifts the window.

    The queryset MUST be ordered by ``-id``.
    """

    page_size = 10
    page_size_query_param = "page_size"
    max_page_size = 100
    last_id_param = "last_id"

    def paginate_queryset(self, queryset, request, view=None):
        self.count = queryset.count()
        page_size = self.get_page_size(request)
        last_id = request.query_params.get(self.last_id_param)
        if last_id is not None:
            try:
                queryset = queryset.filter(id__lt=int(last_id))
            except (TypeError, ValueError):
                pass
        # Fetch one extra row to tell whether a further page exists.
        rows = list(queryset[: page_size + 1])
        has_next = len(rows) > page_size
        rows = rows[:page_size]
        self.next_last_id = rows[-1].id if has_next else None
        return rows

    def get_page_size(self, request):
        size = request.query_params.get(self.page_size_query_param)
        if size:
            try:
                return max(1, min(int(size), self.max_page_size))
            except (TypeError, ValueError):
                pass
        return self.page_size

    def get_paginated_response(self, data):
        return Response(
            {
                "total": self.count,
                "next": self.next_last_id,
                "data": data,
            }
        )

    def get_paginated_response_schema(self, schema):
        return {
            "type": "object",
            "properties": {
                "total": {
                    "type": "integer",
                    "example": 142,
                },
                "next": {
                    "type": "integer",
                    "nullable": True,
                    "example": 1733,
                },
                "data": schema,
            },
        }


class Pagination(PageNumberPagination):
    page_size = 10
    page_size_query_param = "page_size"
    max_page_size = 100

    def get_paginated_response(self, data):
        return Response(
            {
                "current": self.page.number,
                "total": self.page.paginator.count,
                "total_page": self.page.paginator.num_pages,
                "data": data,
            }
        )

    def get_paginated_response_schema(self, schema):
        return {
            "type": "object",
            "properties": {
                "current": {
                    "type": "integer",
                    "example": 123,
                },
                "total": {
                    "type": "integer",
                    "example": 123,
                },
                "total_page": {
                    "type": "integer",
                    "example": 123,
                },
                "data": schema,
            },
        }
