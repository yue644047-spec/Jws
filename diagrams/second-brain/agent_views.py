# -*- coding: utf-8 -*-
"""Compatibility entry points for the current presentation diagrams."""
from presentation_views import agent_map, collaboration_flow


def writing(Canvas, C, STATUS):
    """Legacy entry point; now renders the general collaboration workflow."""
    return collaboration_flow(Canvas, C, STATUS)
