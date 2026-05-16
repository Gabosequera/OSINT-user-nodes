import json
import time
from dataclasses import dataclass
import networkx as nx
from pyvis.network import Network

G = nx.DiGraph()

COLORES = {
    "rojo": "#ff4444",
    "azul": "#0059ff",
    "verde": "#3cff00",
}



@dataclass
class Captured:
  id: str
  username: str
  full_name: str
  is_private: bool
  is_verified: bool
  captured_from: str

def add_target_nodes(G, fileJson, color):
    with open(fileJson, "r", encoding="utf-8") as f:
        data = json.load(f)
        
    captured = [Captured(**u) for u in data]
    
    nodos_added = []

    for u in captured:
      G.add_node(u.username, full_name=u.full_name, ig_id=u.id, color=COLORES[color])
      nodos_added.append(u.username)
    
    return nodos_added

# nodes = add_target_nodes(G, "gabe.json")


def add_edged_target(G, target, nodes):
    for nodo in nodes:
        G.add_edge(target, nodo)
    
# add_edged_target(G, 'gabriel', nodes)

def follow_user_add(G, target, fileJson, color):
    G.add_node(target)
    
    nodes = add_target_nodes(G, fileJson, color)

    add_edged_target(G, target, nodes)

# t0 = time.time()

# follow_user_add(G, 'gabriel', 'gabe.json', 'rojo')
# follow_user_add(G, 'juan', 'jdgrateroly.json', 'azul')
follow_user_add(G, 'miguel', 'followers/igScraper/ig_capture_miguel._.asimo_1778795157107.json', 'verde')
follow_user_add(G, 'gabriel', 'followers/igScraper/ig_capture_ricky_ggb_1778812368797.json', 'rojo')

# t1 = time.time()
# print(f'Creacion de grafo: {t0-t1:}.s')
# print(f'Nodes: {G.number_of_nodes()} | Edged: {G.number_of_edges()}')


net = Network(directed=True, height="1400px", width="100%",
              bgcolor="#1a1a1a", font_color="white")
net.from_nx(G)

net.set_options("""
{
  "physics": {
    "enabled": true,
    "stabilization": {
      "enabled": true,
      "iterations": 100,
      "fit": true
    },
    "barnesHut": {
      "gravitationalConstant": -3000,
      "springLength": 95,
      "damping": 0.4
    },
    "minVelocity": 0.75
  },
  "interaction": {
    "hideEdgesOnDrag": true,
    "hideEdgesOnZoom": true,
    "tooltipDelay": 100
  }
}
""")


# t2 = time.time()
net.write_html("graph.html", notebook=False, open_browser=True)
# t3 = time.time()
# print(f'write_html: {t3-t2:.2f}s')